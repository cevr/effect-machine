/**
 * Machine namespace - fluent builder API for state machines.
 *
 * @example
 * ```ts
 * import { Context, Effect, Layer, Schema } from "effect"
 * import { Machine, State, Event } from "effect-machine"
 *
 * const MyState = State({ Idle: {}, Running: {}, Done: { count: Schema.Number } })
 * const MyEvent = Event({ Start: {}, Loaded: { count: Schema.Number } })
 *
 * class Counter extends Context.Service<
 *   Counter,
 *   { readonly load: () => Effect.Effect<number> }
 * >()("@app/Counter") {}
 *
 * const machine = Machine.make({
 *   state: MyState,
 *   event: MyEvent,
 *   initial: MyState.Idle,
 * })
 *   .on(MyState.Idle, MyEvent.Start, () => MyState.Running)
 *   .task(
 *     MyState.Running,
 *     () => Counter.pipe(Effect.flatMap((counter) => counter.load())),
 *     { onSuccess: (count) => MyEvent.Loaded({ count }) },
 *   )
 *   .on(MyState.Running, MyEvent.Loaded, ({ event }) => MyState.Done({ count: event.count }))
 *   .final(MyState.Done)
 *
 * const CounterLive = Layer.succeed(Counter, { load: () => Effect.succeed(0) })
 * const actor = yield* Machine.spawn(machine).pipe(Effect.provide(CounterLive))
 * ```
 *
 * @module
 */
import type { Duration, Schema, SubscriptionRef } from "effect";
import { Cause, Effect, Exit, Option, Random, Result, Scope } from "effect";

import type { TransitionResult } from "./internal/utils.js";
import {
  getTag,
  INTERNAL_INIT_EVENT,
  INVOKE_EVENT_PREFIX,
  makeReply,
  makeDeferReply,
} from "./internal/utils.js";
import type {
  TaggedOrConstructor,
  BrandedState,
  BrandedEvent,
  SchemaIdBrand,
  StateBrand,
  ExtractReply,
} from "./internal/brands.js";
import { getReplySchemas } from "./schema.js";
import type { MachineStateSchema, MachineEventSchema, VariantsUnion } from "./schema.js";
import { FinalStateError, InvokeNotFoundError } from "./errors.js";
import type { ActorStoppedError, DuplicateActorError } from "./errors.js";
import { makeEventAdvancement } from "./internal/event-advancement.js";
import { shouldPostpone, stepEffect } from "./internal/transition.js";
import { ActorInspection, emitWithTimestamp } from "./internal/inspection.js";
import {
  MachineInitialization,
  type MachineInitialization as MachineInitializationType,
} from "./internal/machine-initialization.js";
import type { BackgroundEffect, SpawnEffect, Transition } from "./internal/machine-definition.js";
import type { ActorClient, ActorRef, ActorSystemService, TransitionInfo } from "./actor.js";
import type { InspectorService } from "./inspection.js";

// ============================================================================
// Core types
// ============================================================================

/**
 * Self reference for sending events back to the machine
 */
export interface MachineRef<Event, State = never> {
  /** Actor-owned current state. Consumers must treat this ref as read-only. */
  readonly state: SubscriptionRef.SubscriptionRef<State>;
  /** Actor-owned latest accepted transition. Consumers must treat this ref as read-only. */
  readonly latestTransition: SubscriptionRef.SubscriptionRef<
    TransitionInfo<State, Event> | undefined
  >;
  readonly send: (event: Event) => Effect.Effect<void>;
  /** Synchronous client for host callback boundaries. */
  readonly client: Pick<
    ActorClient<State & { readonly _tag: string }, Event>,
    "send" | "getSnapshot" | "subscribe"
  >;
  readonly spawn: <S2 extends { readonly _tag: string }, E2 extends { readonly _tag: string }, R2>(
    id: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    machine: Machine<S2, E2, R2, any, any>,
  ) => Effect.Effect<ActorRef<S2, E2>, DuplicateActorError, R2>;
  /**
   * Settle a deferred reply from a spawn handler.
   * Only usable when the transition handler returned `Machine.deferReply(state)`.
   * Returns true if a pending reply was settled, false if none was pending.
   */
  readonly reply: <Reply>(value: Reply) => Effect.Effect<boolean>;
  /**
   * This reference for the effects of one state entry. `owner` is the state scope of that
   * entry. The runtime drops an event of the entry at dequeue when the entry has ended, so
   * a late signal never reaches a later state or a later entry of the same state.
   *
   * @internal
   */
  readonly _forEntry?: (owner: Scope.Scope) => MachineRef<Event, State>;
}

const isStateResolver = <State, Value>(
  value: Value | ((state: State) => Value),
): value is (state: State) => Value => typeof value === "function";

/**
 * Handler context passed to transition handlers
 */
export interface HandlerContext<State, Event> {
  readonly state: State;
  readonly event: Event;
}

/**
 * Handler context passed to state effect handlers (onEnter, spawn, background)
 */
export interface StateHandlerContext<State, Event> {
  readonly actorId: string;
  readonly generation: number;
  readonly state: State;
  readonly event: Event;
  readonly self: MachineRef<Event, State>;
  readonly system: ActorSystemService;
}

/**
 * Transition handler function.
 * When Reply is concrete (event has a reply schema), handler must return Machine.reply().
 * When Reply is never, handler returns plain state.
 */
export type TransitionHandler<S, E, NewState, R, Reply = never> = (
  ctx: HandlerContext<S, E>,
) => TransitionResult<NewState, R, Reply>;

/**
 * State effect handler function
 */
export type StateEffectHandler<S, E, R> = (
  ctx: StateHandlerContext<S, E>,
) => Effect.Effect<void, never, R>;

/** A condition for a transition candidate. Its error channel must be `never`. */
export type GuardPredicate<State, Event, R = never> = (
  ctx: HandlerContext<State, Event>,
) => boolean | Effect.Effect<boolean, never, R>;

// ============================================================================
// Options types
// ============================================================================

/** Options for a state-scoped `.spawn` effect. */
export interface SpawnEffectOptions {
  /** The name `Machine.definition` reports. Defaults to the handler's function name. */
  readonly name?: string;
}

export interface TaskOptions<State, Event, A, E1, ES = Event, EF = Event> {
  readonly onSuccess?: (value: A, ctx: StateHandlerContext<State, Event>) => ES;
  readonly onFailure?: (error: E1, ctx: StateHandlerContext<State, Event>) => EF;
  readonly name?: string;
}

/**
 * Task options where the named handlers are required. The `task` overloads
 * pick a handler set by plain assignability, never by a conditional type over
 * the run's value or error, so a type parameter counts through its constraint.
 */
type TaskOptionsWith<State, Event, A, E1, K extends "onSuccess" | "onFailure"> = TaskOptions<
  State,
  Event,
  A,
  E1
> &
  Required<Pick<TaskOptions<State, Event, A, E1>, K>>;

/**
 * The run of an overload that needs no `onSuccess`. The second member checks
 * the run's value against the event union directly, so a handler parameter
 * typed `any` cannot infer `A` as `any` and skip that check. `A` has no
 * bound: a run that reads its context fixes `A` from an optional handler's
 * parameter, and a wider parameter type would fail the bound.
 */
type EventRun<A, E1, R1, Event> = Effect.Effect<A, E1, R1> & Effect.Effect<Event, E1, R1>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each branch can need other services
type Next<Target> = Target | Effect.Effect<Target, never, any>;

/**
 * The options of `.invoke`. A handler gets the state at that time, and gives the next one.
 * `Success` and `Failure` are inferred, so each branch of a handler can need other services.
 */
export type InvokeOptions<
  State,
  Target,
  A,
  E1,
  Success extends Next<Target> = Next<Target>,
  Failure extends Next<Target> = Next<Target>,
> = {
  readonly onSuccess: (ctx: { readonly state: State; readonly value: A }) => Success;
  /** The name `Machine.definition` reports. Defaults to the function name of the run. */
  readonly name?: string;
} & ([E1] extends [never]
  ? { readonly onFailure?: undefined }
  : { readonly onFailure: (ctx: { readonly state: State; readonly error: E1 }) => Failure });

/** The state union named by a list of state tags or constructors. */
type StatesOf<NS extends ReadonlyArray<unknown>> =
  NS[number] extends TaggedOrConstructor<infer S> ? S : never;

// ============================================================================
// Recovery / Durability
// ============================================================================

/**
 * Recovery resolves the initial state for a generation. Runs during actor.start.
 *
 * For initial start (generation 0): loads persisted state.
 * For supervision restart (generation 1+): reloads state after crash.
 */
export interface Recovery<S> {
  readonly resolve: (ctx: RecoveryContext<S>) => Effect.Effect<Option.Option<S>>;
}

export interface RecoveryContext<S> {
  readonly actorId: string;
  readonly generation: number;
  readonly machineInitial: S;
}

/**
 * Durability saves state after committed transitions. Runs during runtime.
 */
export interface Durability<S, E> {
  readonly save: (commit: DurabilityCommit<S, E>) => Effect.Effect<void>;
  readonly shouldSave?: (state: S, previousState: S) => boolean;
}

export interface DurabilityCommit<S, E> {
  readonly actorId: string;
  readonly generation: number;
  readonly previousState: S;
  readonly nextState: S;
  readonly event: E;
}

/**
 * Actor lifecycle configuration.
 */
export interface Lifecycle<S, E> {
  readonly recovery?: Recovery<S>;
  readonly durability?: Durability<S, E>;
}

/**
 * Configuration for `.timeout()` — gen_statem-style state timeouts.
 *
 * Entering the state starts a timer. Leaving cancels it.
 * `.reenter()` restarts the timer with fresh state values.
 */
export interface TimeoutConfig<State, Event> {
  /** Duration before firing. Static or derived from current state. */
  readonly duration: Duration.Input | ((state: State) => Duration.Input);
  /** Event to send when the timer fires. Static or derived from current state. */
  readonly event: Event | ((state: State) => Event);
}

// ============================================================================
// Definition (read-only view of the registrations)
// ============================================================================

/**
 * One event transition registration. `method` names the builder method:
 * `.from(state, scope => scope.on(...))` reports the same names as the top-level methods.
 * Handlers compute targets at run time, so the definition has no target.
 */
export interface TransitionDefinition<EventTag extends string> {
  readonly method: "on" | "when" | "reenter" | "reenterWhen" | "onAny" | "whenAny";
  readonly event: EventTag;
  readonly guarded: boolean;
  readonly reenter: boolean;
  /** The handler function's `name`; `undefined` for an anonymous handler. */
  readonly handlerName: string | undefined;
  /** The guard function's `name`; `undefined` when unguarded or anonymous. */
  readonly guardName: string | undefined;
}

/** One end of an `.invoke`: its handler gives the next state, and no event names it. */
export interface InvokeOutcomeDefinition {
  /** The `name` of the effect in `StateDefinition.effects`. */
  readonly effect: string | undefined;
  readonly result: "success" | "failure";
}

/** One eventless transition registration (`.immediate` / `.immediateWhen`). */
export interface ImmediateDefinition {
  readonly method: "immediate" | "immediateWhen";
  readonly guarded: boolean;
  readonly handlerName: string | undefined;
  readonly guardName: string | undefined;
}

/**
 * One state-owned Effect. `name` is the spawn's or task's `options.name`; for a spawn
 * or an invoke without it, the function name; `$timeout:<StateTag>` for a timeout.
 */
export interface StateEffectDefinition {
  readonly method: "spawn" | "task" | "timeout" | "invoke";
  readonly name: string | undefined;
}

/** One machine-lifetime Effect. No state owns it. */
export interface BackgroundDefinition {
  readonly method: "background";
  readonly name: string | undefined;
}

/**
 * The registrations of one state. `transitions` is in candidate order: grouped by event
 * tag in first-registration order, registration order inside one tag.
 */
export interface StateDefinition<StateTag extends string, EventTag extends string> {
  readonly tag: StateTag;
  readonly transitions: ReadonlyArray<TransitionDefinition<EventTag>>;
  readonly immediate: ReadonlyArray<ImmediateDefinition>;
  readonly effects: ReadonlyArray<StateEffectDefinition>;
  /** Present when the state has an `.invoke`. */
  readonly outcomes?: ReadonlyArray<InvokeOutcomeDefinition>;
  readonly postponed: ReadonlyArray<EventTag>;
  readonly final: boolean;
}

/**
 * A frozen snapshot of every registration a machine holds, from `Machine.definition`.
 * `states` and `events` follow schema order. `anyState` holds the wildcard transitions,
 * which the runtime tries after a state's own candidates for the same event.
 */
export interface MachineDefinition<StateTag extends string, EventTag extends string> {
  readonly states: ReadonlyArray<StateDefinition<StateTag, EventTag>>;
  readonly events: ReadonlyArray<EventTag>;
  readonly anyState: ReadonlyArray<TransitionDefinition<EventTag>>;
  readonly background: ReadonlyArray<BackgroundDefinition>;
}

// ============================================================================
// Internal helpers
// ============================================================================

/** The private events of one `.invoke`. They carry the result of `run`. */
interface InvokeTags {
  readonly run: unknown;
  readonly name: string | undefined;
  readonly success: string;
  readonly failure: string;
}

/** The `#transitionIndex` key of `.onAny` / `.whenAny` transitions. */
const ANY_STATE_TAG = "*";

/** A function's `name`, or `undefined` when the function is absent or anonymous. */
const functionName = (fn: { readonly name: string } | undefined): string | undefined => {
  if (fn === undefined || fn.name === "") return undefined;
  return fn.name;
};

const transitionMethod = <S, E>(
  anyState: boolean,
  transition: Transition<S, E, never>,
): TransitionDefinition<string>["method"] => {
  const guarded = transition.guard !== undefined;
  if (anyState) {
    if (guarded) return "whenAny";
    return "onAny";
  }
  if (transition.reenter === true) {
    if (guarded) return "reenterWhen";
    return "reenter";
  }
  if (guarded) return "when";
  return "on";
};

const describeTransition = <S, E>(
  anyState: boolean,
  transition: Transition<S, E, never>,
): TransitionDefinition<string> =>
  Object.freeze({
    method: transitionMethod(anyState, transition),
    event: transition.eventTag,
    guarded: transition.guard !== undefined,
    reenter: transition.reenter === true,
    handlerName: functionName(transition.handler),
    guardName: functionName(transition.guard),
  });

const describeImmediate = <S, E>(transition: Transition<S, E, never>): ImmediateDefinition => {
  const guarded = transition.guard !== undefined;
  let method: ImmediateDefinition["method"] = "immediate";
  if (guarded) method = "immediateWhen";
  return Object.freeze({
    method,
    guarded,
    handlerName: functionName(transition.handler),
    guardName: functionName(transition.guard),
  });
};

/**
 * `Array.isArray` widens to `any[]` and does not narrow a
 * `T | ReadonlyArray<T>` union, so the normalization below needs an explicit
 * predicate to stay cast-free.
 */
const isReadonlyArray = <T>(value: T | ReadonlyArray<T>): value is ReadonlyArray<T> =>
  Array.isArray(value);

/** Normalize a single value or a readonly array of values into a readonly array. */
const toReadonlyArray = <T>(valueOrValues: T | ReadonlyArray<T>): ReadonlyArray<T> => {
  if (isReadonlyArray<T>(valueOrValues)) {
    return valueOrValues;
  }
  return [valueOrValues];
};

const emitTaskInspection = <S extends { readonly _tag: string }>(input: {
  readonly actorId: string;
  readonly generation: number;
  readonly state: S;
  readonly taskName: string | undefined;
  readonly phase: "start" | "success" | "failure" | "defect" | "interrupt";
  readonly error?: string;
}) =>
  Effect.flatMap(Effect.serviceOption(ActorInspection), (inspector) => {
    if (Option.isNone(inspector)) return Effect.void;
    return emitWithTimestamp(inspector.value, (timestamp) => ({
      type: "@machine.task",
      actorId: input.actorId,
      generation: input.generation,
      state: input.state,
      taskName: input.taskName,
      phase: input.phase,
      error: input.error,
      timestamp,
    }));
  });

// ============================================================================
// MakeConfig
// ============================================================================

/** A state of the schema `SD`, as `State.Variant.with` accepts it. */
type StateOf<SD extends Record<string, Schema.Struct.Fields>> = VariantsUnion<SD> &
  BrandedState &
  SchemaIdBrand<SD>;

/** An event of the schema `ED`. */
type EventOf<ED extends Record<string, Schema.Struct.Fields>> = VariantsUnion<ED> &
  BrandedEvent &
  SchemaIdBrand<ED>;

/**
 * The bound of a state that a call names: a state that is not final. The tag and the brand
 * tie it to its schema; the full union as bound would be instantiated again by every
 * builder call.
 */
type StateNameOf<SD extends Record<string, Schema.Struct.Fields>, Final extends string = never> = {
  readonly _tag: Exclude<keyof SD & string, Final>;
} & StateBrand &
  SchemaIdBrand<SD>;

/** The bound of an event that a call names. */
type EventNameOf<ED extends Record<string, Schema.Struct.Fields>> = BrandedEvent &
  SchemaIdBrand<ED>;

/**
 * What a live actor does with an event that its state has no handler for.
 *
 * - `ignore`: nothing. This is the default.
 * - `warn`: log a warning.
 * - `fail`: stop with an `UnhandledEventError` defect. Use it in a test or in development.
 *
 * An inspector gets `@machine.unhandled` under every policy. A guard that refuses the event is a
 * decision of the machine, so `warn` and `fail` do not apply to it.
 */
export type UnhandledPolicy = "ignore" | "warn" | "fail";

export interface MakeConfig<
  SD extends Record<string, Schema.Struct.Fields>,
  ED extends Record<string, Schema.Struct.Fields>,
  S extends BrandedState,
  E extends BrandedEvent,
> {
  readonly state: MachineStateSchema<SD> & { Type: S };
  readonly event: MachineEventSchema<ED> & { Type: E };
  readonly initial: S;
  readonly onUnhandled?: UnhandledPolicy | undefined;
}

export interface InputMakeConfig<
  SD extends Record<string, Schema.Struct.Fields>,
  ED extends Record<string, Schema.Struct.Fields>,
  S extends BrandedState,
  E extends BrandedEvent,
  Input,
> {
  readonly state: MachineStateSchema<SD> & { Type: S };
  readonly event: MachineEventSchema<ED> & { Type: E };
  readonly initial: (input: Input) => S;
  readonly onUnhandled?: UnhandledPolicy | undefined;
}

export interface FinalContext<State> {
  readonly state: State;
}

type TagOf<Value> = Value extends { readonly _tag: infer Tag extends string } ? Tag : never;

type TaggedValue<Union, Tagged> = Tagged extends (...args: never[]) => infer Value
  ? Value
  : Tagged extends { readonly _tag: infer Tag }
    ? Extract<Union, { readonly _tag: Tag }>
    : never;

// ============================================================================
// Machine class
// ============================================================================

/**
 * Machine definition with fluent builder API.
 *
 * Type parameters:
 * - `State`: The state union type
 * - `Event`: The event union type
 * - `R`: Effect requirements
 * - `_SD`: State schema definition (for compile-time validation)
 * - `_ED`: Event schema definition (for compile-time validation)
 * - `Final`: The tags that `.final` named so far; no later call takes them
 */
export class Machine<
  State,
  Event,
  R = never,
  _SD extends Record<string, Schema.Struct.Fields> = Record<string, Schema.Struct.Fields>,
  _ED extends Record<string, Schema.Struct.Fields> = Record<string, Schema.Struct.Fields>,
  Input = void,
  Output = State,
  Final extends string = never,
> {
  readonly initial: Input extends void ? State : undefined;
  readonly #initialization: MachineInitializationType<Input, State>;
  readonly #backgroundEffects: Array<BackgroundEffect<State, Event, R>>;
  readonly #finalStates: Set<string>;
  readonly #finalOutputs: Map<string, (state: State) => unknown>;
  readonly #postponeRules: Array<{
    readonly stateTag: string;
    readonly eventTag: string;
  }>;
  readonly stateSchema: MachineStateSchema<_SD> & { readonly Type: State };
  readonly eventSchema: MachineEventSchema<_ED> & { readonly Type: Event };
  readonly #replySchemas: ReadonlyMap<string, Schema.Decoder<unknown>>;
  readonly #transitionIndex: Map<string, Map<string, Array<Transition<State, Event, never>>>>;
  readonly #immediateIndex: Map<string, Array<Transition<State, Event, never>>>;
  readonly #spawnIndex: Map<string, Array<SpawnEffect<State, Event, R>>>;
  readonly #invokes: Array<InvokeTags>;

  /** @internal */
  readonly _onUnhandled: UnhandledPolicy;

  /** @internal */
  constructor(
    initial: State | ((input: Input) => State),
    stateSchema: MachineStateSchema<_SD> & { readonly Type: State },
    eventSchema: MachineEventSchema<_ED> & { readonly Type: Event },
    onUnhandled: UnhandledPolicy = "ignore",
  ) {
    this._onUnhandled = onUnhandled;
    this.#initialization = MachineInitialization.make(initial);
    this.initial = MachineInitialization.staticValue(this.#initialization) as Input extends void
      ? State
      : undefined;
    this.#backgroundEffects = [];
    this.#finalStates = new Set();
    this.#finalOutputs = new Map();
    this.#postponeRules = [];
    this.#transitionIndex = new Map();
    this.#immediateIndex = new Map();
    this.#spawnIndex = new Map();
    this.#invokes = [];
    this.#replySchemas = getReplySchemas(eventSchema) ?? new Map();
    this.stateSchema = stateSchema;
    this.eventSchema = eventSchema;
  }

  // ---- on ----

  from<NS extends StateNameOf<_SD, Final>, R1>(
    state: TaggedOrConstructor<NS>,
    build: (
      scope: TransitionScope<State, Event, R, _SD, _ED, NS, Input, Output>,
    ) => TransitionScope<State, Event, R, _SD, _ED, NS, Input, Output, R1>,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  from<NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>, R1>(
    states: NS,
    build: (
      scope: TransitionScope<
        State,
        Event,
        R,
        _SD,
        _ED,
        NS[number] extends TaggedOrConstructor<infer S extends StateNameOf<_SD, Final>> ? S : never,
        Input,
        Output
      >,
    ) => TransitionScope<
      State,
      Event,
      R,
      _SD,
      _ED,
      NS[number] extends TaggedOrConstructor<infer S extends StateNameOf<_SD, Final>> ? S : never,
      Input,
      Output,
      R1
    >,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  from(
    stateOrStates:
      | TaggedOrConstructor<StateNameOf<_SD, Final>>
      | ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>,
    build: (
      scope: TransitionScope<State, Event, R, _SD, _ED, StateNameOf<_SD, Final>, Input, Output>,
    ) => TransitionScope<
      State,
      Event,
      R,
      _SD,
      _ED,
      StateNameOf<_SD, Final>,
      Input,
      Output,
      unknown
    >,
  ) {
    const states = toReadonlyArray(stateOrStates);
    build(new TransitionScope(this, states));
    return this;
  }

  /** @internal */
  scopeTransition<NS extends StateNameOf<_SD, Final>, NE extends EventNameOf<_ED>, R1, RG = never>(
    states: ReadonlyArray<TaggedOrConstructor<NS>>,
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<NS, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
    reenter: boolean,
    guard?: GuardPredicate<NS, NE, RG>,
  ): Machine<State, Event, R | R1 | RG, _SD, _ED, Input, Output, Final> {
    for (const state of states) {
      this.addTransition(
        state,
        event,
        handler as unknown as TransitionHandler<NS, NE, BrandedState, never>,
        reenter,
        guard,
      );
    }
    return this;
  }

  /** Register transition for a single state */
  on<NS extends StateNameOf<_SD, Final>, NE extends EventNameOf<_ED>, R1 = never>(
    state: TaggedOrConstructor<NS>,
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<NS, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** Register transition for multiple states (handler receives union of state types) */
  on<
    NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>,
    NE extends EventNameOf<_ED>,
    R1 = never,
  >(
    states: NS,
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<
      NS[number] extends TaggedOrConstructor<infer S> ? S : never,
      NE,
      StateOf<_SD>,
      R1,
      ExtractReply<NE>
    >,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /* eslint-disable @typescript-eslint/no-explicit-any -- overload implementation */
  on(
    stateOrStates: any,
    event: any,
    handler: any,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const states = toReadonlyArray(stateOrStates);
    for (const s of states) {
      this.addTransition(s, event, handler, false);
    }
    return this;
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  // ---- when ----

  /** Register a conditional transition for a single state. */
  when<NS extends StateNameOf<_SD, Final>, NE extends EventNameOf<_ED>, RG = never, R1 = never>(
    state: TaggedOrConstructor<NS>,
    event: TaggedOrConstructor<NE>,
    predicate: GuardPredicate<NS, NE, RG>,
    handler: TransitionHandler<NS, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
  ): Machine<State, Event, R | RG | R1, _SD, _ED, Input, Output, Final>;
  /** Register a conditional transition for multiple states. */
  when<
    NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>,
    NE extends EventNameOf<_ED>,
    RG = never,
    R1 = never,
  >(
    states: NS,
    event: TaggedOrConstructor<NE>,
    predicate: GuardPredicate<NS[number] extends TaggedOrConstructor<infer S> ? S : never, NE, RG>,
    handler: TransitionHandler<
      NS[number] extends TaggedOrConstructor<infer S> ? S : never,
      NE,
      StateOf<_SD>,
      R1,
      ExtractReply<NE>
    >,
  ): Machine<State, Event, R | RG | R1, _SD, _ED, Input, Output, Final>;
  /* eslint-disable @typescript-eslint/no-explicit-any -- overload implementation */
  when(
    stateOrStates: any,
    event: any,
    predicate: any,
    handler: any,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const states = toReadonlyArray(stateOrStates);
    for (const state of states) {
      this.addTransition(state, event, handler, false, predicate);
    }
    return this;
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  // ---- reenter ----

  /**
   * Like `on()`, but forces onEnter/spawn to run even when transitioning to the same state tag.
   * Use this to restart timers, re-run spawned effects, or reset state-scoped effects.
   */
  /** Single state */
  reenter<NS extends StateNameOf<_SD, Final>, NE extends EventNameOf<_ED>, R1 = never>(
    state: TaggedOrConstructor<NS>,
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<NS, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** Multiple states */
  reenter<
    NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>,
    NE extends EventNameOf<_ED>,
    R1 = never,
  >(
    states: NS,
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<
      NS[number] extends TaggedOrConstructor<infer S> ? S : never,
      NE,
      StateOf<_SD>,
      R1,
      ExtractReply<NE>
    >,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  reenter(
    stateOrStates: any,
    event: any,
    handler: any,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    let states: any[];
    /* eslint-enable @typescript-eslint/no-explicit-any */
    if (Array.isArray(stateOrStates)) {
      states = stateOrStates;
    } else {
      states = [stateOrStates];
    }
    for (const s of states) {
      this.addTransition(s, event, handler, true);
    }
    return this;
  }

  /** Register a conditional reenter transition for a single state. */
  reenterWhen<
    NS extends StateNameOf<_SD, Final>,
    NE extends EventNameOf<_ED>,
    RG = never,
    R1 = never,
  >(
    state: TaggedOrConstructor<NS>,
    event: TaggedOrConstructor<NE>,
    predicate: GuardPredicate<NS, NE, RG>,
    handler: TransitionHandler<NS, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
  ): Machine<State, Event, R | RG | R1, _SD, _ED, Input, Output, Final>;
  /** Register a conditional reenter transition for multiple states. */
  reenterWhen<
    NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>,
    NE extends EventNameOf<_ED>,
    RG = never,
    R1 = never,
  >(
    states: NS,
    event: TaggedOrConstructor<NE>,
    predicate: GuardPredicate<NS[number] extends TaggedOrConstructor<infer S> ? S : never, NE, RG>,
    handler: TransitionHandler<
      NS[number] extends TaggedOrConstructor<infer S> ? S : never,
      NE,
      StateOf<_SD>,
      R1,
      ExtractReply<NE>
    >,
  ): Machine<State, Event, R | RG | R1, _SD, _ED, Input, Output, Final>;
  /* eslint-disable @typescript-eslint/no-explicit-any -- overload implementation */
  reenterWhen(
    stateOrStates: any,
    event: any,
    predicate: any,
    handler: any,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const states = toReadonlyArray(stateOrStates);
    for (const state of states) {
      this.addTransition(state, event, handler, true, predicate);
    }
    return this;
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  // ---- onAny ----

  /**
   * Register a wildcard transition that fires from any state when no specific transition matches.
   * Specific `.on()` transitions always take priority over `.onAny()`.
   */
  onAny<NE extends EventNameOf<_ED>, R1 = never>(
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<StateOf<_SD>, NE, StateOf<_SD>, R1>,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final> {
    const eventTag = getTag(event);
    const transition: Transition<State, Event, never> = {
      stateTag: ANY_STATE_TAG,
      eventTag,
      handler: handler as unknown as Transition<State, Event, never>["handler"],
      reenter: false,
    };
    this.registerTransition(transition);
    return this;
  }

  /** Register a conditional wildcard transition. */
  whenAny<NE extends EventNameOf<_ED>, RG = never, R1 = never>(
    event: TaggedOrConstructor<NE>,
    predicate: GuardPredicate<StateOf<_SD>, NE, RG>,
    handler: TransitionHandler<StateOf<_SD>, NE, StateOf<_SD>, R1>,
  ): Machine<State, Event, R | RG | R1, _SD, _ED, Input, Output, Final> {
    const eventTag = getTag(event);
    const transition: Transition<State, Event, never> = {
      stateTag: ANY_STATE_TAG,
      eventTag,
      handler: handler as unknown as Transition<State, Event, never>["handler"],
      reenter: false,
      guard: predicate as unknown as GuardPredicate<State, Event, never>,
    };
    this.registerTransition(transition);
    return this;
  }

  /** @internal */
  private addTransition<NS extends BrandedState, NE extends BrandedEvent, RG = never>(
    state: TaggedOrConstructor<NS>,
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<NS, NE, BrandedState, unknown, ExtractReply<NE>>,
    reenter: boolean,
    guard?: GuardPredicate<NS, NE, RG>,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const stateTag = getTag(state);
    const eventTag = getTag(event);

    const transition: Transition<State, Event, never> = {
      stateTag,
      eventTag,
      handler: handler as unknown as Transition<State, Event, never>["handler"],
      reenter,
      guard: guard as unknown as GuardPredicate<State, Event, never> | undefined,
    };

    this.registerTransition(transition);

    return this;
  }

  // ---- immediate ----

  /**
   * Register an eventless transition. The actor runs immediate transitions until stable.
   * UI observers see only the stable state.
   */
  immediate<NS extends StateNameOf<_SD, Final>, R1 = never>(
    state: TaggedOrConstructor<NS>,
    handler: TransitionHandler<NS, EventOf<_ED>, StateOf<_SD>, R1>,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  immediate<NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>, R1 = never>(
    states: NS,
    handler: TransitionHandler<
      NS[number] extends TaggedOrConstructor<infer S> ? S : never,
      EventOf<_ED>,
      StateOf<_SD>,
      R1
    >,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /* eslint-disable @typescript-eslint/no-explicit-any -- overload implementation */
  immediate(
    stateOrStates: any,
    handler: any,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const states = toReadonlyArray(stateOrStates);
    for (const state of states) {
      const stateTag = getTag(state);
      const transitions = this.#immediateIndex.get(stateTag) ?? [];
      transitions.push({
        stateTag,
        eventTag: "",
        handler,
      });
      this.#immediateIndex.set(stateTag, transitions);
    }
    return this;
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  /** Register a conditional eventless transition for a single state. */
  immediateWhen<NS extends StateNameOf<_SD, Final>, RG = never, R1 = never>(
    state: TaggedOrConstructor<NS>,
    predicate: GuardPredicate<NS, EventOf<_ED>, RG>,
    handler: TransitionHandler<NS, EventOf<_ED>, StateOf<_SD>, R1>,
  ): Machine<State, Event, R | RG | R1, _SD, _ED, Input, Output, Final>;
  /** Register a conditional eventless transition for multiple states. */
  immediateWhen<
    NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>,
    RG = never,
    R1 = never,
  >(
    states: NS,
    predicate: GuardPredicate<
      NS[number] extends TaggedOrConstructor<infer S> ? S : never,
      EventOf<_ED>,
      RG
    >,
    handler: TransitionHandler<
      NS[number] extends TaggedOrConstructor<infer S> ? S : never,
      EventOf<_ED>,
      StateOf<_SD>,
      R1
    >,
  ): Machine<State, Event, R | RG | R1, _SD, _ED, Input, Output, Final>;
  /* eslint-disable @typescript-eslint/no-explicit-any -- overload implementation */
  immediateWhen(
    stateOrStates: any,
    predicate: any,
    handler: any,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const states = toReadonlyArray(stateOrStates);
    for (const state of states) {
      const stateTag = getTag(state);
      const transitions = this.#immediateIndex.get(stateTag) ?? [];
      transitions.push({ stateTag, eventTag: "", handler, guard: predicate });
      this.#immediateIndex.set(stateTag, transitions);
    }
    return this;
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  // ---- spawn ----

  /**
   * State-scoped effect that is forked on state entry and automatically cancelled on state exit.
   *
   * @example
   * ```ts
   * machine.spawn(State.Loading, ({ self, state }) =>
   *   Effect.gen(function* () {
   *     yield* Effect.addFinalizer(() => Effect.log("Leaving Loading"));
   *     const data = yield* Http.get(state.url);
   *     yield* self.send(Event.Loaded({ data }));
   *   }),
   * );
   * ```
   *
   * `options.name` sets the name `Machine.definition` reports. Use it for an `Effect.fn`
   * handler or an inline arrow, which have no function name.
   */
  /** Single state */
  spawn<NS extends StateNameOf<_SD, Final>, R1>(
    state: TaggedOrConstructor<NS>,
    handler: StateEffectHandler<NS, EventOf<_ED>, Scope.Scope | R1>,
    options?: SpawnEffectOptions,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** Multiple states */
  spawn<NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>, R1>(
    states: NS,
    handler: StateEffectHandler<
      NS[number] extends TaggedOrConstructor<infer S> ? S : never,
      EventOf<_ED>,
      Scope.Scope | R1
    >,
    options?: SpawnEffectOptions,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  spawn(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stateOrStates: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: any,
    options?: SpawnEffectOptions,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    // An `Effect.fn` handler or an inline arrow has no function name.
    const name = options?.name ?? functionName(handler);
    return this.registerStateEffect(stateOrStates, handler, "spawn", name);
  }

  /** The one registration path for `spawn`, `task` and `timeout`. */
  private registerStateEffect(
    stateOrStates:
      | TaggedOrConstructor<BrandedState>
      | ReadonlyArray<TaggedOrConstructor<BrandedState>>,
    handler: SpawnEffect<State, Event, R>["handler"],
    method: SpawnEffect<State, Event, R>["method"],
    name: string | undefined,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const states = toReadonlyArray(stateOrStates);
    for (const s of states) {
      const stateTag = getTag(s);
      const spawnEffect: SpawnEffect<State, Event, R> = { stateTag, handler, method, name };
      const effects = this.#spawnIndex.get(stateTag) ?? [];
      effects.push(spawnEffect);
      this.#spawnIndex.set(stateTag, effects);
    }
    return this;
  }

  /** @internal */
  _findTransitions(
    stateTag: string,
    eventTag: string,
  ): ReadonlyArray<Transition<State, Event, never>> {
    const specific = this.#transitionIndex.get(stateTag)?.get(eventTag) ?? [];
    const wildcard = this.#transitionIndex.get(ANY_STATE_TAG)?.get(eventTag) ?? [];
    if (specific.length === 0) return wildcard;
    if (wildcard.length === 0) return specific;
    return [...specific, ...wildcard];
  }

  /** @internal */
  _findSpawnEffects(stateTag: string): ReadonlyArray<SpawnEffect<State, Event, R>> {
    return this.#spawnIndex.get(stateTag) ?? [];
  }

  /** @internal */
  _findImmediateTransitions(stateTag: string): ReadonlyArray<Transition<State, Event, never>> {
    return this.#immediateIndex.get(stateTag) ?? [];
  }

  /** @internal */
  _backgroundEffectEntries(): Iterable<BackgroundEffect<State, Event, R>> {
    return this.#backgroundEffects.values();
  }

  /** @internal */
  _isFinal(stateTag: string): boolean {
    return this.#finalStates.has(stateTag);
  }

  /** @internal */
  _initial(input?: unknown): State {
    return MachineInitialization.resolve(this.#initialization, input);
  }

  /** @internal */
  _output(state: State): Output {
    const resolve = this.#finalOutputs.get((state as { readonly _tag: string })._tag);
    if (resolve === undefined) return state as unknown as Output;
    return resolve(state) as Output;
  }

  /** @internal */
  _shouldPostpone(stateTag: string, eventTag: string): boolean {
    return this.#postponeRules.some(
      (rule) => rule.stateTag === stateTag && rule.eventTag === eventTag,
    );
  }

  /** @internal */
  _hasPostponeRules(): boolean {
    return this.#postponeRules.length > 0;
  }

  /** @internal */
  _replySchema(eventTag: string): Schema.Decoder<unknown> | undefined {
    return this.#replySchemas.get(eventTag);
  }

  /**
   * Snapshot of the indexes the runtime selects from. Every array and entry is a new
   * frozen value: the builder still pushes into the internal arrays.
   *
   * @internal
   */
  _definition(): MachineDefinition<string, string> {
    const describeTransitions = (stateTag: string): ReadonlyArray<TransitionDefinition<string>> => {
      const transitionsByEvent = this.#transitionIndex.get(stateTag);
      if (transitionsByEvent === undefined) return Object.freeze([]);
      return Object.freeze(
        Array.from(transitionsByEvent).flatMap(([eventTag, transitions]) => {
          if (eventTag.startsWith(INVOKE_EVENT_PREFIX)) return [];
          return transitions.map((transition) =>
            describeTransition(stateTag === ANY_STATE_TAG, transition),
          );
        }),
      );
    };
    const describeOutcomes = (
      stateTag: string,
    ): Pick<StateDefinition<string, string>, "outcomes"> => {
      const transitions = this.#transitionIndex.get(stateTag);
      const outcomes = this.#invokes.flatMap(({ name, success, failure }) =>
        [
          { tag: success, outcome: { effect: name, result: "success" as const } },
          { tag: failure, outcome: { effect: name, result: "failure" as const } },
        ]
          .filter(({ tag }) => transitions?.has(tag) === true)
          .map(({ outcome: described }) => Object.freeze(described)),
      );
      if (outcomes.length === 0) return {};
      return { outcomes: Object.freeze(outcomes) };
    };
    const states = Object.keys(this.stateSchema.variants).map(
      (tag): StateDefinition<string, string> =>
        Object.freeze({
          tag,
          transitions: describeTransitions(tag),
          immediate: Object.freeze((this.#immediateIndex.get(tag) ?? []).map(describeImmediate)),
          effects: Object.freeze(
            (this.#spawnIndex.get(tag) ?? []).map((effect): StateEffectDefinition =>
              Object.freeze({ method: effect.method, name: effect.name }),
            ),
          ),
          ...describeOutcomes(tag),
          postponed: Object.freeze([
            ...new Set(
              this.#postponeRules
                .filter((rule) => rule.stateTag === tag)
                .map((rule) => rule.eventTag),
            ),
          ]),
          final: this.#finalStates.has(tag),
        }),
    );
    return Object.freeze({
      states: Object.freeze(states),
      events: Object.freeze(Object.keys(this.eventSchema.variants)),
      anyState: describeTransitions(ANY_STATE_TAG),
      background: Object.freeze(
        this.#backgroundEffects.map((effect): BackgroundDefinition =>
          Object.freeze({ method: "background", name: functionName(effect.handler) }),
        ),
      ),
    });
  }

  private registerTransition(transition: Transition<State, Event, never>): void {
    const events = this.#transitionIndex.get(transition.stateTag) ?? new Map();
    const transitions = events.get(transition.eventTag) ?? [];
    transitions.push(transition);
    events.set(transition.eventTag, transitions);
    this.#transitionIndex.set(transition.stateTag, events);
  }

  // ---- task ----

  /**
   * State-scoped task that runs on entry and sends success/failure events.
   * Interrupts do not emit failure events.
   *
   * The options must give `onSuccess` unless `run` succeeds with an event of
   * this machine, and must give `onFailure` unless `run` cannot fail:
   * - `.task(State.X, run, { onSuccess, onFailure })` — any run
   * - `.task(State.X, run, { onFailure })` — run succeeds with an event
   * - `.task(State.X, run, { onSuccess })` — run cannot fail
   * - `.task(State.X, run, {})` — run succeeds with an event and cannot fail
   * - `.task([State.X, State.Y], run, opts)` — multi-state, same rule
   *
   * The overload order is load-bearing: the overloads that require a handler
   * come first, so `A` and `E1` infer the same way for every call, and the
   * one-state group comes last, so a missing handler reports against the run.
   */
  task<NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>, A, E1, R1>(
    states: NS,
    run: (
      ctx: StateHandlerContext<StatesOf<NS>, EventOf<_ED>>,
    ) => Effect.Effect<A, E1, Scope.Scope | R1>,
    options: TaskOptionsWith<StatesOf<NS>, EventOf<_ED>, A, E1, "onSuccess" | "onFailure">,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** Several states; the run cannot fail: `onSuccess` is required. */
  task<NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>, A, R1>(
    states: NS,
    run: (
      ctx: StateHandlerContext<StatesOf<NS>, EventOf<_ED>>,
    ) => Effect.Effect<A, never, Scope.Scope | R1>,
    options: TaskOptionsWith<StatesOf<NS>, EventOf<_ED>, A, never, "onSuccess">,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** Several states; the run succeeds with an event and can fail: `onFailure` is required. */
  task<NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>, A, E1, R1>(
    states: NS,
    run: (
      ctx: StateHandlerContext<StatesOf<NS>, EventOf<_ED>>,
    ) => EventRun<A, E1, Scope.Scope | R1, EventOf<_ED>>,
    options: TaskOptionsWith<StatesOf<NS>, EventOf<_ED>, A, E1, "onFailure">,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** Several states; the run succeeds with an event and cannot fail: no handler is required. */
  task<NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>, A, R1>(
    states: NS,
    run: (
      ctx: StateHandlerContext<StatesOf<NS>, EventOf<_ED>>,
    ) => EventRun<A, never, Scope.Scope | R1, EventOf<_ED>>,
    options: TaskOptions<StatesOf<NS>, EventOf<_ED>, A, never>,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** One state; the run can fail and succeeds with any value: both handlers are required. */
  task<NS extends StateNameOf<_SD, Final>, A, E1, R1>(
    state: TaggedOrConstructor<NS>,
    run: (ctx: StateHandlerContext<NS, EventOf<_ED>>) => Effect.Effect<A, E1, Scope.Scope | R1>,
    options: TaskOptionsWith<NS, EventOf<_ED>, A, E1, "onSuccess" | "onFailure">,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** One state; the run cannot fail: `onSuccess` is required. */
  task<NS extends StateNameOf<_SD, Final>, A, R1>(
    state: TaggedOrConstructor<NS>,
    run: (ctx: StateHandlerContext<NS, EventOf<_ED>>) => Effect.Effect<A, never, Scope.Scope | R1>,
    options: TaskOptionsWith<NS, EventOf<_ED>, A, never, "onSuccess">,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** One state; the run succeeds with an event and can fail: `onFailure` is required. */
  task<NS extends StateNameOf<_SD, Final>, A, E1, R1>(
    state: TaggedOrConstructor<NS>,
    run: (
      ctx: StateHandlerContext<NS, EventOf<_ED>>,
    ) => EventRun<A, E1, Scope.Scope | R1, EventOf<_ED>>,
    options: TaskOptionsWith<NS, EventOf<_ED>, A, E1, "onFailure">,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /** One state; the run succeeds with an event and cannot fail: no handler is required. */
  task<NS extends StateNameOf<_SD, Final>, A, R1>(
    state: TaggedOrConstructor<NS>,
    run: (
      ctx: StateHandlerContext<NS, EventOf<_ED>>,
    ) => EventRun<A, never, Scope.Scope | R1, EventOf<_ED>>,
    options: TaskOptions<NS, EventOf<_ED>, A, never>,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final>;
  /* eslint-disable @typescript-eslint/no-explicit-any -- overload implementation */
  task(
    stateOrStates: any,
    run: any,
    options: any,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    return this.registerTask(stateOrStates, run, options, "task");
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  /* eslint-disable @typescript-eslint/no-explicit-any -- shared body of the untyped task and timeout implementations */
  private registerTask(
    stateOrStates: any,
    run: any,
    options: any,
    method: "task" | "timeout" | "invoke",
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const handler = Effect.fn("effect-machine.task")(function* (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ctx: StateHandlerContext<any, any>,
    ) {
      yield* emitTaskInspection({
        actorId: ctx.actorId,
        generation: ctx.generation,
        state: ctx.state,
        taskName: options.name,
        phase: "start",
      });

      // @effect-diagnostics anyUnknownInErrorContext:off — implementation overload uses `any`
      const exit = yield* Effect.exit(run(ctx));

      if (Exit.isSuccess(exit)) {
        yield* emitTaskInspection({
          actorId: ctx.actorId,
          generation: ctx.generation,
          state: ctx.state,
          taskName: options.name,
          phase: "success",
        });
        let successEvent = exit.value;
        if (options.onSuccess !== undefined) {
          successEvent = options.onSuccess(exit.value, ctx);
        }
        yield* ctx.self.send(successEvent);
        yield* Effect.yieldNow;
        return;
      }

      const cause = exit.cause;
      if (Cause.hasInterruptsOnly(cause)) {
        yield* emitTaskInspection({
          actorId: ctx.actorId,
          generation: ctx.generation,
          state: ctx.state,
          taskName: options.name,
          phase: "interrupt",
        });
        return;
      }
      if (Cause.hasDies(cause) || Cause.hasInterrupts(cause)) {
        yield* emitTaskInspection({
          actorId: ctx.actorId,
          generation: ctx.generation,
          state: ctx.state,
          taskName: options.name,
          phase: "defect",
          error: Cause.pretty(cause),
        });
        // @effect-diagnostics anyUnknownInErrorContext:off
        return yield* Effect.failCause(cause).pipe(Effect.orDie);
      }
      const error = Option.getOrThrow(Cause.findErrorOption(cause));
      yield* emitTaskInspection({
        actorId: ctx.actorId,
        generation: ctx.generation,
        state: ctx.state,
        taskName: options.name,
        phase: "failure",
        error: Cause.pretty(cause),
      });
      if (options.onFailure !== undefined) {
        yield* ctx.self.send(options.onFailure(error, ctx));
        yield* Effect.yieldNow;
        return;
      }
      // @effect-diagnostics anyUnknownInErrorContext:off
      return yield* Effect.failCause(cause).pipe(Effect.orDie);
    });

    // The wrapper is anonymous, so the task name comes from `options.name`.
    return this.registerStateEffect(
      stateOrStates,
      handler as SpawnEffect<State, Event, R>["handler"],
      method,
      options.name,
    );
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  // ---- invoke ----

  /**
   * State-scoped call whose result goes to a state. No event is declared for the result, so
   * nothing outside the machine can send one. The handlers run in the actor like a transition:
   * `state` is the state at that time, with every update since the entry.
   *
   * Give `onFailure` unless `run` cannot fail. A result that comes after its state ended is
   * dropped. A handler that returns the same state does not run the call again.
   *
   * @example
   * ```ts
   * machine.invoke(State.Applying, applyCard, {
   *   onSuccess: ({ state, value }) => State.Applied.with(state, { balance: value }),
   *   onFailure: ({ state, error }) => State.Failed.with(state, { error }),
   * });
   * ```
   */
  invoke<
    NS extends ReadonlyArray<TaggedOrConstructor<StateNameOf<_SD, Final>>>,
    A,
    E1,
    R1,
    Success extends Next<StateOf<_SD>>,
    Failure extends Next<StateOf<_SD>> = never,
  >(
    states: NS,
    run: (
      ctx: StateHandlerContext<StatesOf<NS>, EventOf<_ED>>,
    ) => Effect.Effect<A, E1, Scope.Scope | R1>,
    options: InvokeOptions<StatesOf<NS>, StateOf<_SD>, A, E1, Success, Failure>,
  ): Machine<
    State,
    Event,
    R | R1 | Effect.Services<Success | Failure>,
    _SD,
    _ED,
    Input,
    Output,
    Final
  >;
  /** One state. */
  invoke<
    NS extends StateNameOf<_SD, Final>,
    A,
    E1,
    R1,
    Success extends Next<StateOf<_SD>>,
    Failure extends Next<StateOf<_SD>> = never,
  >(
    state: TaggedOrConstructor<NS>,
    run: (ctx: StateHandlerContext<NS, EventOf<_ED>>) => Effect.Effect<A, E1, Scope.Scope | R1>,
    options: InvokeOptions<NS, StateOf<_SD>, A, E1, Success, Failure>,
  ): Machine<
    State,
    Event,
    R | R1 | Effect.Services<Success | Failure>,
    _SD,
    _ED,
    Input,
    Output,
    Final
  >;
  /* eslint-disable @typescript-eslint/no-explicit-any -- overload implementation */
  invoke(
    stateOrStates: any,
    run: any,
    options: any,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const name = options.name ?? functionName(run);
    const states = toReadonlyArray(stateOrStates);
    const taken = ({ success }: InvokeTags): boolean =>
      states.some((state) => this.#transitionIndex.get(getTag(state))?.has(success) === true);
    let tags = this.#invokes.find((invoke) => invoke.run === run && !taken(invoke));
    if (tags === undefined) {
      const prefix = `${INVOKE_EVENT_PREFIX}${this.#invokes.length}.${name ?? "run"}`;
      tags = { run, name, success: `${prefix}.success`, failure: `${prefix}.failure` };
      this.#invokes.push(tags);
    }
    const { success, failure } = tags;
    for (const state of states) {
      this.addTransition(
        state,
        { _tag: success } as any,
        (({ state: current, event }: any) =>
          options.onSuccess({ state: current, value: event.value })) as any,
        false,
      );
      if (options.onFailure === undefined) continue;
      this.addTransition(
        state,
        { _tag: failure } as any,
        (({ state: current, event }: any) =>
          options.onFailure({ state: current, error: event.error })) as any,
        false,
      );
    }
    const onSuccess = (value: unknown) => ({ _tag: success, value });
    let handlers: { onSuccess: typeof onSuccess; onFailure?: (error: unknown) => unknown } = {
      onSuccess,
    };
    if (options.onFailure !== undefined) {
      handlers = { onSuccess, onFailure: (error) => ({ _tag: failure, error }) };
    }
    return this.registerTask(stateOrStates, run, { ...handlers, name }, "invoke");
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  /** @internal */
  _outcome(run: unknown, result: Result.Result<unknown, unknown>): Event {
    const tags = this.#invokes.find((invoke) => invoke.run === run);
    if (tags === undefined) {
      throw InvokeNotFoundError.make({
        message: "Machine.outcome: the machine has no .invoke of this function.",
      });
    }
    return Result.match(result, {
      onSuccess: (value) => ({ _tag: tags.success, value }),
      onFailure: (error) => ({ _tag: tags.failure, error }),
    }) as Event;
  }

  // ---- timeout ----

  /**
   * State timeout — gen_statem's `state_timeout`.
   *
   * Entering the state starts a timer. Leaving cancels it (via state scope).
   * `.reenter()` restarts the timer with fresh state values.
   * Compiles to `.task()` internally — preserves `@machine.task` inspection events.
   *
   * @example
   * ```ts
   * machine
   *   .timeout(State.Loading, {
   *     duration: Duration.seconds(30),
   *     event: Event.Timeout,
   *   })
   *   // Dynamic duration from state
   *   .timeout(State.Retrying, {
   *     duration: (state) => Duration.seconds(state.backoff),
   *     event: Event.GiveUp,
   *   })
   * ```
   */
  timeout<NS extends StateNameOf<_SD, Final>>(
    state: TaggedOrConstructor<NS>,
    config: TimeoutConfig<NS, EventOf<_ED>>,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const stateTag = getTag(state);
    const duration = config.duration;
    const event = config.event;
    const resolveDuration = (currentState: NS): Duration.Input => {
      if (isStateResolver(duration)) return duration(currentState);
      return duration;
    };
    const resolveEvent = (currentState: NS): EventOf<_ED> => {
      if (isStateResolver(event)) return event(currentState);
      return event;
    };

    return this.registerTask(
      state,
      (ctx: StateHandlerContext<NS, EventOf<_ED>>) => Effect.sleep(resolveDuration(ctx.state)),
      {
        onSuccess: (_: void, ctx: StateHandlerContext<NS, EventOf<_ED>>) => resolveEvent(ctx.state),
        name: `$timeout:${stateTag}`,
      },
      "timeout",
    );
  }

  // ---- background ----

  /**
   * Machine-lifetime effect that is forked on actor spawn and runs until the actor stops.
   * Each handler receives the generation Scope. It closes when the generation stops.
   *
   * @example
   * ```ts
   * machine.background(({ self }) =>
   *   Effect.forever(
   *     Effect.sleep("30 seconds").pipe(Effect.andThen(self.send(Event.Ping))),
   *   ),
   * );
   * ```
   */
  background<R1>(
    handler: StateEffectHandler<State, Event, Scope.Scope | R1>,
  ): Machine<State, Event, R | R1, _SD, _ED, Input, Output, Final> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.#backgroundEffects as any[]).push({
      handler: handler as unknown as BackgroundEffect<State, Event, R>["handler"],
    });
    return this;
  }
  // ---- postpone ----

  /**
   * Postpone events — gen_statem's event postpone.
   *
   * When a matching event arrives in the given state, it is buffered instead of
   * processed. After the next state transition (tag change), all buffered events
   * are drained through the loop in FIFO order.
   *
   * Reply-bearing events (from `call`/`ask`) in the postpone buffer are settled
   * with `ActorStoppedError` on stop/interrupt/final-state.
   *
   * @example
   * ```ts
   * machine
   *   .postpone(State.Connecting, Event.Data)           // single event
   *   .postpone(State.Connecting, [Event.Data, Event.Cmd]) // multiple events
   * ```
   */
  postpone<NS extends StateNameOf<_SD, Final>>(
    state: TaggedOrConstructor<NS>,
    events:
      | TaggedOrConstructor<EventNameOf<_ED>>
      | ReadonlyArray<TaggedOrConstructor<EventNameOf<_ED>>>,
  ): Machine<State, Event, R, _SD, _ED, Input, Output, Final> {
    const stateTag = getTag(state);
    const eventList = toReadonlyArray(events);
    for (const ev of eventList) {
      const eventTag = getTag(ev);
      this.#postponeRules.push({ stateTag, eventTag });
    }
    return this;
  }

  // ---- final ----

  /**
   * The machine stops when it enters this state; `output` makes its result. A final state
   * has no handlers: a later call that names it does not compile, and an earlier one makes
   * `.final` throw a `FinalStateError`.
   */
  final<Tagged extends TaggedOrConstructor<StateOf<_SD>>>(
    state: Tagged,
  ): Machine<
    State,
    Event,
    R,
    _SD,
    _ED,
    Input,
    Output | TaggedValue<State, Tagged>,
    Final | TagOf<TaggedValue<State, Tagged>>
  >;
  final<Tagged extends TaggedOrConstructor<StateOf<_SD>>, O>(
    state: Tagged,
    output: (ctx: FinalContext<TaggedValue<State, Tagged>>) => O,
  ): Machine<
    State,
    Event,
    R,
    _SD,
    _ED,
    Input,
    Output | O,
    Final | TagOf<TaggedValue<State, Tagged>>
  >;
  final<NS extends StateNameOf<_SD>, O>(
    state: TaggedOrConstructor<NS>,
    output?: (ctx: FinalContext<NS>) => O,
  ): Machine<State, Event, R, _SD, _ED, Input, Output | NS | O, Final | NS["_tag"]> {
    const stateTag = getTag(state);
    if (
      this.#transitionIndex.has(stateTag) ||
      this.#immediateIndex.has(stateTag) ||
      this.#spawnIndex.has(stateTag) ||
      this.#postponeRules.some((rule) => rule.stateTag === stateTag)
    ) {
      throw FinalStateError.make({
        tag: stateTag,
        message: `"${stateTag}" is final, but it has handlers. They can never run: remove them.`,
      });
    }
    this.#finalStates.add(stateTag);
    if (output === undefined) {
      this.#finalOutputs.set(stateTag, (finalState) => finalState);
    } else {
      this.#finalOutputs.set(stateTag, (finalState) =>
        output({ state: finalState as unknown as NS }),
      );
    }
    return this as Machine<State, Event, R, _SD, _ED, Input, Output | NS | O, Final | NS["_tag"]>;
  }

  // ---- build ----

  // ---- Static factory ----

  static make<
    SD extends Record<string, Schema.Struct.Fields>,
    ED extends Record<string, Schema.Struct.Fields>,
    S extends BrandedState,
    E extends BrandedEvent,
  >(config: MakeConfig<SD, ED, S, E>): Machine<S, E, never, SD, ED, void, never>;
  static make<
    SD extends Record<string, Schema.Struct.Fields>,
    ED extends Record<string, Schema.Struct.Fields>,
    S extends BrandedState,
    E extends BrandedEvent,
    Input,
  >(config: InputMakeConfig<SD, ED, S, E, Input>): Machine<S, E, never, SD, ED, Input, never>;
  static make<
    SD extends Record<string, Schema.Struct.Fields>,
    ED extends Record<string, Schema.Struct.Fields>,
    S extends BrandedState,
    E extends BrandedEvent,
    Input,
  >(
    config: MakeConfig<SD, ED, S, E> | InputMakeConfig<SD, ED, S, E, Input>,
  ): Machine<S, E, never, SD, ED, Input, never> {
    return new Machine<S, E, never, SD, ED, Input, never>(
      config.initial,
      config.state,
      config.event,
      config.onUnhandled,
    );
  }
}

class TransitionScope<
  State,
  Event,
  R,
  _SD extends Record<string, Schema.Struct.Fields>,
  _ED extends Record<string, Schema.Struct.Fields>,
  SelectedState extends StateNameOf<_SD>,
  Input,
  Output,
  RAdded = never,
> {
  constructor(
    private readonly machine: Machine<State, Event, R, _SD, _ED, Input, Output>,
    private readonly states: ReadonlyArray<TaggedOrConstructor<SelectedState>>,
  ) {}

  on<NE extends EventNameOf<_ED>, R1 = never>(
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<SelectedState, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
  ): TransitionScope<State, Event, R, _SD, _ED, SelectedState, Input, Output, RAdded | R1> {
    this.machine.scopeTransition(this.states, event, handler, false);
    return this as TransitionScope<
      State,
      Event,
      R,
      _SD,
      _ED,
      SelectedState,
      Input,
      Output,
      RAdded | R1
    >;
  }

  reenter<NE extends EventNameOf<_ED>, R1 = never>(
    event: TaggedOrConstructor<NE>,
    handler: TransitionHandler<SelectedState, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
  ): TransitionScope<State, Event, R, _SD, _ED, SelectedState, Input, Output, RAdded | R1> {
    this.machine.scopeTransition(this.states, event, handler, true);
    return this as TransitionScope<
      State,
      Event,
      R,
      _SD,
      _ED,
      SelectedState,
      Input,
      Output,
      RAdded | R1
    >;
  }

  when<NE extends EventNameOf<_ED>, RG = never, R1 = never>(
    event: TaggedOrConstructor<NE>,
    predicate: GuardPredicate<SelectedState, NE, RG>,
    handler: TransitionHandler<SelectedState, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
  ): TransitionScope<State, Event, R, _SD, _ED, SelectedState, Input, Output, RAdded | RG | R1> {
    this.machine.scopeTransition(this.states, event, handler, false, predicate);
    return this as TransitionScope<
      State,
      Event,
      R,
      _SD,
      _ED,
      SelectedState,
      Input,
      Output,
      RAdded | RG | R1
    >;
  }

  reenterWhen<NE extends EventNameOf<_ED>, RG = never, R1 = never>(
    event: TaggedOrConstructor<NE>,
    predicate: GuardPredicate<SelectedState, NE, RG>,
    handler: TransitionHandler<SelectedState, NE, StateOf<_SD>, R1, ExtractReply<NE>>,
  ): TransitionScope<State, Event, R, _SD, _ED, SelectedState, Input, Output, RAdded | RG | R1> {
    this.machine.scopeTransition(this.states, event, handler, true, predicate);
    return this as TransitionScope<
      State,
      Event,
      R,
      _SD,
      _ED,
      SelectedState,
      Input,
      Output,
      RAdded | RG | R1
    >;
  }
}

// ============================================================================
// make function (alias for Machine.make)
// ============================================================================

export const make = Machine.make;

// ============================================================================
// spawn function - simple actor creation without ActorSystem
// ============================================================================

import { createActor, ActorScope } from "./actor.js";
import type { Supervision } from "./supervision.js";

/**
 * Spawn an actor directly without ActorSystem ceremony.
 *
 * **Single actor, no registry.** Caller manages lifetime via `actor.stop`.
 * If an `ActorScope` exists in context, cleanup attaches automatically on scope close.
 * Use `Machine.scoped` to bridge from `Scope` to `ActorScope`.
 *
 * For registry, lookup by ID, persistence, or multi-actor coordination,
 * use `ActorSystem` / `system.spawn` instead.
 *
 * @example
 * ```ts
 * // Fire-and-forget — caller manages lifetime
 * const actor = yield* Machine.spawn(machine);
 * yield* actor.start;
 * yield* actor.send(Event.Start);
 * yield* actor.awaitFinal;
 * yield* actor.stop;
 *
 * // Scope-aware — auto-cleans up on scope close
 * yield* Effect.scoped(Machine.scoped(Effect.gen(function* () {
 *   const actor = yield* Machine.spawn(machine);
 *   yield* actor.start;
 *   yield* actor.send(Event.Start);
 *   // actor.stop called automatically when scope closes
 * })));
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMachine<S, E, R, Input = void, Output = S> = Machine<S, E, R, any, any, Input, Output>;

export type SpawnOptions<S, E, Input> = {
  readonly id?: string;
  readonly hydrate?: S;
  readonly supervision?: Supervision.Policy;
  readonly lifecycle?: Lifecycle<S, E>;
  readonly inspect?: InspectorService<S, E>;
} & ([Input] extends [void] ? { readonly input?: never } : { readonly input: Input });

const spawnImpl = Effect.fn("effect-machine.spawn")(function* <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
  Input,
  Output,
>(machine: AnyMachine<S, E, R, Input, Output>, idOrOptions?: string | SpawnOptions<S, E, Input>) {
  let opts: SpawnOptions<S, E, Input> | undefined;
  if (typeof idOrOptions === "string") {
    opts = { id: idOrOptions } as SpawnOptions<S, E, Input>;
  } else {
    opts = idOrOptions;
  }
  const actorId = opts?.id ?? `actor-${(yield* Random.next).toString(36).slice(2)}`;
  const machineInitial = machine._initial(opts?.input);
  const initialState = opts?.hydrate ?? machineInitial;
  const actor = yield* createActor(actorId, machine, {
    initialState,
    machineInitial,
    hydrated: opts?.hydrate !== undefined,
    supervision: opts?.supervision,
    lifecycle: opts?.lifecycle,
    inspect: opts?.inspect,
  });

  // If an ActorScope exists in context, attach cleanup automatically
  const maybeScope = yield* Effect.serviceOption(ActorScope);
  if (Option.isSome(maybeScope)) {
    yield* Scope.addFinalizer(maybeScope.value, actor.stop);
  }

  return actor;
});

/**
 * Spawn an actor from a machine.
 *
 * @example
 * ```ts
 * const actor = yield* Machine.spawn(machine);
 *
 * // With lifecycle (recovery + durability)
 * const actor = yield* Machine.spawn(machine, {
 *   inspect: consoleInspector(),
 *   lifecycle: {
 *     recovery: { resolve: (ctx) => storage.get("actor-state") },
 *     durability: { save: (commit) => storage.set("actor-state", commit.nextState) },
 *   },
 * });
 * ```
 */
export const spawn: {
  <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R, Output>(
    machine: AnyMachine<S, E, R, void, Output>,
    options?: string | SpawnOptions<S, E, void>,
  ): Effect.Effect<ActorRef<S, E, Output>, never, R>;
  <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R, Input, Output>(
    machine: AnyMachine<S, E, R, Input, Output>,
    options: SpawnOptions<S, E, Input>,
  ): Effect.Effect<ActorRef<S, E, Output>, never, R>;
} = spawnImpl;

const runImpl = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
  Input,
  Output,
>(
  machine: AnyMachine<S, E, R, Input, Output>,
  options?: string | SpawnOptions<S, E, Input>,
): Effect.Effect<Output, ActorStoppedError, R> =>
  Effect.acquireUseRelease(
    spawnImpl(machine, options),
    (actor) => actor.start.pipe(Effect.andThen(actor.awaitOutput)),
    (actor) => actor.stop,
  );

/** Run one actor to final output and always release its resources. */
export const run: {
  <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R, Output>(
    machine: AnyMachine<S, E, R, void, Output>,
    options?: string | SpawnOptions<S, E, void>,
  ): Effect.Effect<Output, ActorStoppedError, R>;
  <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R, Input, Output>(
    machine: AnyMachine<S, E, R, Input, Output>,
    options: SpawnOptions<S, E, Input>,
  ): Effect.Effect<Output, ActorStoppedError, R>;
} = runImpl;

/**
 * Wrap an effect to provide an `ActorScope` from the current `Scope`.
 *
 * Actors spawned inside will attach cleanup finalizers to this scope,
 * so they are automatically stopped when the scope closes.
 *
 * @example
 * ```ts
 * yield* Effect.scoped(
 *   Machine.scoped(
 *     Effect.gen(function* () {
 *       const actor = yield* Machine.spawn(machine);
 *       yield* actor.start;
 *       // actor auto-stopped when scope closes
 *     }),
 *   ),
 * );
 * ```
 */
export const scoped = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.flatMap(Effect.service(Scope.Scope), (scope) =>
    Effect.provideService(effect, ActorScope, scope),
  );

/**
 * Replay events through a machine to compute the final state.
 *
 * Folds events through transition handlers — the same state computation
 * that runs in a live actor, minus runtime side effects:
 * - Transition handlers run (pure or effectful — they compute state)
 * - `self.send`/`self.spawn` are no-ops (stubbed)
 * - Spawn effects, background effects, and timeouts do NOT run
 * - Postpone rules are respected (postponed events drain on state change)
 * - Final states stop replay (remaining events ignored)
 * - Unhandled events are silently skipped (matches live actor behavior)
 *
 * Use `from` to replay from a snapshot midpoint instead of the machine's initial state.
 *
 * @example
 * ```ts
 * // Restore from event log
 * const state = yield* Machine.replay(machine, savedEvents);
 * const actor = yield* Machine.spawn(machine, { hydrate: state });
 *
 * // Restore from snapshot + tail events
 * const state = yield* Machine.replay(machine, tailEvents, { from: snapshot });
 * const actor = yield* Machine.spawn(machine, { hydrate: state });
 * ```
 */
const replayImpl = Effect.fn("effect-machine.replay")(function* <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
  Input,
>(
  input: AnyMachine<S, E, R, Input, unknown>,
  events: ReadonlyArray<E>,
  options?: ReplayOptions<S, Input>,
) {
  const machine = input;
  const from = options?.from ?? machine._initial(options?.input);
  const initial = yield* stepEffect(machine, from, { _tag: INTERNAL_INIT_EVENT } as E);
  const advancement = makeEventAdvancement({
    initial: initial.newState,
    isFinal: (state: S) => machine._isFinal(state._tag),
    shouldPostpone: (state: S, event: E) => shouldPostpone(machine, state._tag, event._tag),
    postpone: (_state: S, event: E) => Effect.succeed({ input: event, value: undefined }),
    process: (state: S, event: E) =>
      stepEffect(machine, state, event).pipe(
        Effect.map((result) => ({
          state: result.newState,
          transitioned: result.transitioned,
          stateChanged: result.lifecycleRan,
          shouldStop: result.isFinal,
          value: undefined,
        })),
      ),
  });

  for (const event of events) {
    yield* advancement.advance(event);
  }

  return advancement.state;
});

export type ReplayOptions<S, Input> =
  | { readonly from: S; readonly input?: never }
  | ([Input] extends [void]
      ? { readonly from?: never; readonly input?: never }
      : { readonly from?: never; readonly input: Input });

export const replay: {
  <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    machine: Machine<S, E, R, any, any, void, any>,
    events: ReadonlyArray<E>,
    options?: ReplayOptions<S, void>,
  ): Effect.Effect<S, never, R>;
  <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R, Input>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    machine: Machine<S, E, R, any, any, Input, any>,
    events: ReadonlyArray<E>,
    options: ReplayOptions<S, Input>,
  ): Effect.Effect<S, never, R>;
} = replayImpl;

/**
 * Read-only snapshot of every registration a machine holds: per state, its transitions
 * in candidate order, immediate transitions, state-owned Effects, postponed events and
 * final flag; per machine, the any-state transitions and background Effects.
 *
 * It reads the indexes the runtime selects from, so it cannot drift from runtime
 * behavior. It reports registration names, not targets: handlers compute targets at
 * run time. Use `Machine.replay` to find the target of a transition.
 *
 * @example
 * ```ts
 * const definition = Machine.definition(machine);
 * const pairs = definition.states.flatMap((state) =>
 *   state.transitions.map((transition) => `${state.tag}/${transition.event}`),
 * );
 * ```
 */
export const definition = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accept every machine; a union of machines with different Input has no common inferred Input
  machine: Machine<S, E, any, any, any, any, any>,
): MachineDefinition<S["_tag"], E["_tag"]> =>
  // The schema variants carry exactly the state and event tags.
  machine._definition() as MachineDefinition<S["_tag"], E["_tag"]>;

export { initialStep, initialStepSync, step, stepSync } from "./step.js";
export type { InitialStep, StateEffect, Step, StepOutcome } from "./step.js";
export { audit, explore, exploreSync, graph } from "./graph.js";
export type {
  Exploration,
  ExploredEdge,
  ExploredState,
  ExploreOptions,
  GraphEdge,
  GraphState,
  MachineAudit,
  MachineGraph,
} from "./graph.js";

// Reply helpers
export const reply = makeReply;
export const deferReply = makeDeferReply;
export type { DeferReplyResult, ReplyResult } from "./internal/utils.js";

// Supervision (Machine.supervise) deferred to a dedicated PR — requires
// deeper integration with the runtime kernel for defect detection and
// restart semantics that don't fit cleanly into the current ActorRef surface.

// @effect-diagnostics missingPipeableSignature:off -- the machine is the subject
/**
 * The end of an `.invoke` as an event, for `Machine.step`, `Machine.explore` and
 * `Machine.replay`. The live actor makes it itself. `invoked` is the function that `.invoke` got;
 * it throws when the machine has no such call.
 *
 * @example
 * ```ts
 * const applied = Machine.outcome(machine, applyCard, Result.succeed(20));
 * Machine.stepSync(machine, State.Applying({ code }), applied).state; // State.Applied
 * ```
 */
export const outcome = <S, E, A, E1>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accept every machine
  machine: Machine<S, E, any, any, any, any, any, any>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the run reads the state of its machine
  invoked: (ctx: any) => Effect.Effect<A, E1, any>,
  result: Result.Result<NoInfer<A>, NoInfer<E1>>,
): E => machine._outcome(invoked, result);
// @effect-diagnostics missingPipeableSignature:on
