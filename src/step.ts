/**
 * One event in one state, without an actor: `Machine.step` and its variants.
 *
 * @module
 */
import { Effect, Option } from "effect";

import { entryEffects, isDefect, shouldPostpone, stepImmediate } from "./internal/transition.js";
import type { ProcessEventResult } from "./internal/transition.js";
import { INTERNAL_INIT_EVENT, isEffect } from "./internal/utils.js";
import type { Machine, ReplayOptions, StateEffectDefinition } from "./machine.js";

interface Tagged {
  readonly _tag: string;
}

/** An effect that a state owns, by its registration. The step describes it and does not run it. */
export interface StateEffect<StateTag extends string> extends StateEffectDefinition {
  readonly state: StateTag;
}

/**
 * What a state did with an event.
 *
 * - `transitioned`: a handler ran.
 * - `rejected`: the state has handlers for the event, but no guard passed.
 * - `unhandled`: the state has no handler for the event.
 * - `postponed`: the actor keeps the event for the next state.
 * - `stopped`: the state is final, so the actor takes no events.
 */
export type StepOutcome = "transitioned" | "rejected" | "unhandled" | "postponed" | "stopped";

/** The state after an actor starts, and the effects that it starts. */
export interface InitialStep<S extends Tagged, E> {
  /** The state after the eventless transitions. */
  readonly state: S;
  /** The eventless transitions, in order. */
  readonly transitions: ProcessEventResult<S, E>["transitions"];
  readonly start: ReadonlyArray<StateEffect<S["_tag"]>>;
  /** The machine stops in this state. */
  readonly final: boolean;
}

/** The result of one event in one state. */
export interface Step<S extends Tagged, E> extends InitialStep<S, E> {
  readonly outcome: StepOutcome;
  /** The state was entered, so its effects restart. False for an update inside one state. */
  readonly entered: boolean;
  readonly stop: ReadonlyArray<StateEffect<S["_tag"]>>;
  /** The value of `Machine.reply`, for an event with a reply. */
  readonly reply: Option.Option<unknown>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type StepMachine<S, E, R, Input> = Machine<S, E, R, any, any, Input, any>;

const describe = <S extends Tagged, E extends Tagged, R, Input>(
  machine: StepMachine<S, E, R, Input>,
  state: S,
): ReadonlyArray<StateEffect<S["_tag"]>> =>
  entryEffects(machine, state).map(({ method, name }) => ({ state: state._tag, method, name }));

/** Run `use` on a value now, or on the result of an Effect later. */
const mapStep = <A, B>(step: A | Effect.Effect<A>, use: (value: A) => B): B | Effect.Effect<B> => {
  if (!isEffect(step)) return use(step);
  if (isDefect(step)) return step;
  return Effect.map(step, use);
};

const toEffect = <A>(step: A | Effect.Effect<A>): Effect.Effect<A> => {
  if (isEffect(step)) return step;
  return Effect.succeed(step);
};

const toSync = <A>(step: A | Effect.Effect<A>): A => {
  if (!isEffect(step)) return step;
  // A handler that threw gives its defect as an Exit. Any other Effect needs a fiber to run in.
  if (isDefect(step)) return Effect.runSync(step);
  return Effect.runSync(Effect.die("A guard or a handler returned an Effect. Use Machine.step."));
};

const take = <S extends Tagged, E extends Tagged, R, Input>(
  machine: StepMachine<S, E, R, Input>,
  state: S,
  event: E,
): Step<S, E> | Effect.Effect<Step<S, E>> => {
  const stay = (outcome: StepOutcome): Step<S, E> => ({
    outcome,
    state,
    transitions: [],
    entered: false,
    stop: [],
    start: [],
    final: machine._isFinal(state._tag),
    reply: Option.none(),
  });
  if (machine._isFinal(state._tag)) return stay("stopped");
  if (shouldPostpone(machine, state._tag, event._tag)) return stay("postponed");
  return mapStep(stepImmediate(machine, state, event), (result) => {
    if (!result.transitioned) {
      if (machine._findTransitions(state._tag, event._tag).length === 0) return stay("unhandled");
      return stay("rejected");
    }
    let stop: Step<S, E>["stop"] = [];
    let start: Step<S, E>["start"] = [];
    if (result.lifecycleRan) {
      stop = describe(machine, state);
      start = describe(machine, result.newState);
    }
    let reply: Step<S, E>["reply"] = Option.none();
    if (result.hasReply) reply = Option.some(result.reply);
    return {
      outcome: "transitioned",
      state: result.newState,
      transitions: result.transitions,
      entered: result.lifecycleRan,
      stop,
      start,
      final: result.isFinal,
      reply,
    };
  });
};

const begin = <S extends Tagged, E extends Tagged, R, Input>(
  machine: StepMachine<S, E, R, Input>,
  options: ReplayOptions<S, Input> | undefined,
): InitialStep<S, E> | Effect.Effect<InitialStep<S, E>> => {
  const from = options?.from ?? machine._initial(options?.input);
  // eslint-disable-next-line effect/noAs -- internal eventless-transition sentinel
  return mapStep(stepImmediate(machine, from, { _tag: INTERNAL_INIT_EVENT } as E), (result) => ({
    state: result.newState,
    transitions: result.transitions,
    start: describe(machine, result.newState),
    final: machine._isFinal(result.newState._tag),
  }));
};

// @effect-diagnostics missingPipeableSignature:off -- the machine is the subject, and options depend on its input
/**
 * What the actor does with one event in one state: the next state, and the effects to stop and
 * to start. It runs the guards and the handlers, starts no fibers and reads no clock. The live
 * actor takes the same step.
 *
 * An event that the state postpones changes nothing. Offer it again in the next state, or use
 * `Machine.replay`, which keeps the postponed events.
 *
 * @example
 * ```ts
 * const step = yield* Machine.step(machine, State.Idle, Event.Start);
 * step.state; // State.Loading
 * step.start; // [{ state: "Loading", method: "task", name: "load" }]
 * ```
 */
export const step = <S extends Tagged, E extends Tagged, R, Input>(
  machine: StepMachine<S, E, R, Input>,
  state: S,
  event: E,
): Effect.Effect<Step<S, E>, never, R> =>
  Effect.suspend(() => toEffect(take(machine, state, event)));

/**
 * `Machine.step` as a plain function, whatever services the effects of the machine need. It
 * throws when a guard or a handler returns an Effect.
 */
export const stepSync = <S extends Tagged, E extends Tagged, R, Input>(
  machine: StepMachine<S, E, R, Input>,
  state: S,
  event: E,
): Step<S, E> => toSync(take(machine, state, event));

/** The options are optional only for a machine without an input. */
export interface InitialStepFunction {
  <S extends Tagged, E extends Tagged, R>(
    machine: StepMachine<S, E, R, void>,
    options?: ReplayOptions<S, void>,
  ): Effect.Effect<InitialStep<S, E>, never, R>;
  <S extends Tagged, E extends Tagged, R, Input>(
    machine: StepMachine<S, E, R, Input>,
    options: ReplayOptions<S, Input>,
  ): Effect.Effect<InitialStep<S, E>, never, R>;
}

/** `InitialStepFunction` without the Effect. */
export interface InitialStepSyncFunction {
  <S extends Tagged, E extends Tagged, R>(
    machine: StepMachine<S, E, R, void>,
    options?: ReplayOptions<S, void>,
  ): InitialStep<S, E>;
  <S extends Tagged, E extends Tagged, R, Input>(
    machine: StepMachine<S, E, R, Input>,
    options: ReplayOptions<S, Input>,
  ): InitialStep<S, E>;
}

const initialStepImpl = <S extends Tagged, E extends Tagged, R, Input>(
  machine: StepMachine<S, E, R, Input>,
  options?: ReplayOptions<S, Input>,
): Effect.Effect<InitialStep<S, E>, never, R> =>
  Effect.suspend(() => toEffect(begin(machine, options)));

/** The state that an actor starts in, after the eventless transitions, and the effects to start. */
export const initialStep: InitialStepFunction = initialStepImpl;

const initialStepSyncImpl = <S extends Tagged, E extends Tagged, R, Input>(
  machine: StepMachine<S, E, R, Input>,
  options?: ReplayOptions<S, Input>,
): InitialStep<S, E> => toSync(begin(machine, options));

/** `Machine.initialStep` as a plain function. It throws as `Machine.stepSync` does. */
export const initialStepSync: InitialStepSyncFunction = initialStepSyncImpl;
// @effect-diagnostics missingPipeableSignature:on
