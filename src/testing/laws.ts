/**
 * The conformance kit: laws that every machine must hold, checked on generated runs of a live
 * actor. `Machine.step` is the model.
 *
 * @module
 */
import {
  Arbitrary,
  Cause,
  Context,
  Data,
  Effect,
  Equal,
  Exit,
  Fiber,
  Formatter,
  Layer,
  Metric,
  Scheduler,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { AssertionError } from "../errors.js";
import { audit, graph } from "../graph.js";
import type { InspectionEvent } from "../inspection.js";
import { spawn } from "../machine.js";
import type { Machine, MachineRef, ReplayOptions } from "../machine.js";
import { initialStep, step as takeStep } from "../step.js";
import { isSerializable } from "../schema.js";
import type { InitialStep, Step } from "../step.js";
import { OrderedScheduler } from "./settle.js";

interface Tagged {
  readonly _tag: string;
}

/**
 * The laws of the kit.
 *
 * - `step`: `Machine.step` gives the states of the live actor. A handler that reads a counter, a
 *   random number or other outside state breaks it.
 * - `defect`: no event and no effect makes the actor die.
 * - `immutable`: nothing changes a state in place.
 * - `final`: a stopped actor takes no event.
 * - `effects`: an entry starts the effects of its state again, and nothing else starts them.
 * - `leak`: when a state is left, no fiber of its effects still runs. The same for the actor.
 * - `postpone`: a postponed event arrives one time, in the first state that does not postpone it.
 * - `stale`: an event that the effect of a left state sent does not arrive.
 * - `rest`: after each move the machine comes to rest. It does not send itself events for ever.
 * - `stuck`: each state that is not final has a way out.
 * - `persist`: a state of `State.serializable` is the same after it was JSON text. A value that
 *   its own schema refuses, or a schema that loses a part of it, breaks this law.
 */
export type Law =
  | "step"
  | "defect"
  | "immutable"
  | "final"
  | "effects"
  | "leak"
  | "postpone"
  | "stale"
  | "rest"
  | "stuck"
  | "persist";

/**
 * What happens to an actor, in order: an event, or a wait in ms on the test clock. The moves in
 * an inner list happen at one time.
 */
export type Script<E> = ReadonlyArray<E | number | ReadonlyArray<E | number>>;

/** One run. `order` picks the order of ready fibers: 0 is the order of an app. */
export interface ScriptedRun<E> {
  readonly script: Script<E>;
  readonly order?: number;
}

/** A generated run. Of the events in a move, the actor gets the first that its state handles. */
export interface GeneratedRun<E> {
  readonly items: ReadonlyArray<{
    readonly move: number | ReadonlyArray<E>;
    /** The next move happens at the same time. */
    readonly burst: boolean;
  }>;
  readonly order: number;
}

/** One event that the live actor took. */
export interface Taken<S extends Tagged, E extends Tagged> {
  readonly from: S;
  readonly event: E;
  readonly to: S;
  readonly outcome: Step<S, E>["outcome"];
}

/** A finished run of a live actor. */
export interface MachineRun<S extends Tagged, E extends Tagged> {
  readonly script: Script<E>;
  /** Every state that the actor entered or wrote, also those that an eventless transition passed. */
  readonly states: ReadonlyArray<S>;
  /** Every event that the actor took, also those that its effects sent. */
  readonly taken: ReadonlyArray<Taken<S, E>>;
  readonly final: boolean;
}

export interface RunOptions<E> {
  /**
   * The events to send: a list of examples or an `Arbitrary`. Default: any event of the event
   * schema.
   */
  readonly events?: ReadonlyArray<E> | Arbitrary.Arbitrary<E>;
  /** The waits to try, in ms. Give the durations of the machine. Default: 100, 1,000 and 60,000. */
  readonly waits?: ReadonlyArray<number>;
  /** The largest number of events and waits in one run. Default: 50. */
  readonly maxLength?: number;
}

export type LawOptions<
  S extends Tagged,
  E extends Tagged,
  Input,
  Services,
  LayerError,
> = ReplayOptions<S, Input> &
  RunOptions<E> & {
    /**
     * The services of the machine. The kit builds the layer two times for each run, for the actor
     * and for the model, so a fake that keeps state is safe.
     */
    readonly layer?: Layer.Layer<Services, LayerError>;
    /** A property of your own. It runs after each run with the services of the actor. */
    readonly check?: (
      run: MachineRun<S, E>,
    ) => void | Effect.Effect<unknown, unknown, NoInfer<Services>>;
    /** Laws that this machine breaks for a reason. */
    readonly skip?: ReadonlyArray<Law>;
    /** The number of generated runs. Default: 100. */
    readonly runs?: number;
    readonly seed?: number;
    /** Check only this run: a script from a failure, or a value from `runs`. */
    readonly run?: ScriptedRun<E> | GeneratedRun<E>;
  };

/** What the runs covered. */
export interface LawReport<StateTag extends string, EventTag extends string> {
  readonly runs: number;
  readonly unvisitedStates: ReadonlyArray<StateTag>;
  /** Events that no run got a state to handle. */
  readonly untakenEvents: ReadonlyArray<EventTag>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- accept every machine, as Machine.audit does
type AnyMachine<S, E, R, Input> = Machine<S, E, R, any, any, Input, any>;

const MAX_CANDIDATES = 8;
const MAX_LENGTH = 50;
const MAX_SHRINKS = 1000;
/** The events that a machine can take after one move before the kit calls it an endless loop. */
const MAX_EVENTS_PER_MOVE = 1000;

const integer = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));

// @effect-diagnostics missingPipeableSignature:off -- the machine is the subject
/**
 * Generated runs of a machine, for `it.effect.prop` or `Arbitrary.checkEffect`. `assertLaws`
 * uses them itself.
 */
export const runs = <S extends Tagged, E extends Tagged, R, Input>(
  machine: AnyMachine<S, E, R, Input>,
  options?: RunOptions<E>,
): Arbitrary.Arbitrary<GeneratedRun<E>> => {
  const wait = Arbitrary.schema(Schema.Literals(options?.waits ?? [100, 1000, 60_000]));
  const events = Arbitrary.array(eventArbitrary(machine, options?.events), {
    minLength: 1,
    maxLength: MAX_CANDIDATES,
  });
  // One of four moves is a wait.
  const kind = Arbitrary.schema(integer(3));
  const anyMove = Arbitrary.flatMap(
    kind,
    (value): Arbitrary.Arbitrary<number | ReadonlyArray<E>> => {
      if (value === 3) return wait;
      return events;
    },
  );
  const maxLength = options?.maxLength ?? MAX_LENGTH;
  const parts = Arbitrary.all({
    moves: Arbitrary.array(anyMove, { maxLength }),
    // Apart from the moves and after them: the shrinker visits a part once, and a burst that
    // the first moves needed is often not needed by the last ones.
    bursts: Arbitrary.array(Arbitrary.schema(integer(1)), { maxLength }),
    order: Arbitrary.schema(integer(1000)),
  });
  return Arbitrary.map(parts, ({ bursts, moves, order }) => ({
    // The bursts repeat, so a short list still reaches the last move.
    items: moves.map((move, index) => ({ move, burst: bursts[index % bursts.length] === 1 })),
    order,
  }));
};

// @effect-diagnostics missingPipeableSignature:on

const eventArbitrary = <S extends Tagged, E extends Tagged, R, Input>(
  machine: AnyMachine<S, E, R, Input>,
  events: RunOptions<E>["events"],
): Arbitrary.Arbitrary<E> => {
  if (events === undefined) return Arbitrary.schema(machine.eventSchema as Schema.Schema<E>);
  if (Arbitrary.isArbitrary(events)) return events as Arbitrary.Arbitrary<E>;
  const examples = events as ReadonlyArray<E>;
  return Arbitrary.map(
    Arbitrary.schema(Schema.Literals(examples.map((_, index) => index))),
    (index) => examples[index] as E,
  );
};

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const isPlain = (value: object): boolean => {
  if (Array.isArray(value)) return true;
  // A variant of State or Event has its own prototype and is plain data too.
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype || "_tag" in value;
};

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** A copy of the plain data in a value. Class instances and functions stay shared. */
const copyPlain = <A>(value: A, seen = new Map<object, unknown>()): A => {
  if (!isObject(value) || !isPlain(value)) return value;
  const known = seen.get(value);
  if (known !== undefined) return known as A;
  let copy: object = Object.create(Object.getPrototypeOf(value));
  if (Array.isArray(value)) copy = [];
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (property === undefined || key === "length") continue;
    if ("value" in property) property.value = copyPlain(property.value, seen);
    Object.defineProperty(copy, key, { ...property, configurable: true });
  }
  return copy as A;
};

const same = (left: unknown, right: unknown, seen = new Set<object>()): boolean => {
  if (Object.is(left, right)) return true;
  if (!isObject(left) || !isObject(right)) return false;
  if (!isPlain(left) || !isPlain(right)) return Equal.equals(left, right);
  if (seen.has(left)) return true;
  seen.add(left);
  const keys = Object.keys(left);
  return (
    Array.isArray(left) === Array.isArray(right) &&
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) && same(Reflect.get(left, key), Reflect.get(right, key), seen),
    )
  );
};

/** A variant without fields is a value that also has its own `with` function. */
const withoutFunctions = (value: object): object =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => typeof field !== "function"));

const show = (value: unknown): string => Formatter.format(value);

const showEvent = (event: Tagged): string => {
  // A variant without fields is a value that also has its own `with` function.
  const fields = Object.entries(event).filter(
    ([key, value]) => key !== "_tag" && typeof value !== "function",
  );
  if (fields.length === 0) return `Event.${event._tag}`;
  return `Event.${event._tag}(${show(Object.fromEntries(fields))})`;
};

const showScript = (script: Script<Tagged>): string => {
  const items = script.map((item) => {
    if (typeof item === "number") return String(item);
    if (Array.isArray(item)) return showScript(item);
    return showEvent(item as Tagged);
  });
  return `[${items.join(", ")}]`;
};

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

/** The effects of one entry of a state, with the fibers that they started. */
interface Entry {
  readonly started: string[];
  live: number;
}

/** The entry that a fiber belongs to. Every fiber that an effect forks inherits it. */
const Owner = Context.Reference<Entry | undefined>("effect-machine/testing/Owner", {
  defaultValue: () => undefined,
});

const countFibers: Metric.FiberRuntimeMetricsService = {
  recordFiberStart: (context) => {
    const owner = Context.get(context as Context.Context<never>, Owner);
    if (owner !== undefined) owner.live += 1;
  },
  recordFiberEnd: (context) => {
    const owner = Context.get(context as Context.Context<never>, Owner);
    if (owner !== undefined) owner.live -= 1;
  },
};

const ownedBy = (owner: Entry) =>
  Context.make(Owner, owner).pipe(Context.add(Metric.FiberRuntimeMetrics, countFibers));

const effectName = (effect: { readonly method: string; readonly name: string | undefined }) => {
  if (effect.name === undefined) return effect.method;
  return `${effect.method} ${effect.name}`;
};

/** An event that the live actor took, with what the model said at the same time. */
interface Observed<S extends Tagged, E extends Tagged> {
  readonly event: E;
  readonly state: S;
  /** The state before the handler ran. */
  readonly before: S;
  readonly model: Fiber.Fiber<Step<S, E>>;
  readonly transitions: Array<{ readonly from: S; readonly to: S }>;
  outcome: "transitioned" | "rejected" | "unhandled" | "defect" | undefined;
}

class Violation {
  constructor(
    readonly law: Law | "check",
    readonly detail: string,
  ) {}
}

class RunFailure<S extends Tagged, E extends Tagged> extends Data.TaggedError(
  "effect-machine/testing/laws/RunFailure",
)<{
  readonly violation: Violation;
  readonly run: MachineRun<S, E>;
  readonly order: number;
}> {}

const runMachine = Effect.fn("effect-machine.testing.run")(function* <
  S extends Tagged,
  E extends Tagged,
  R,
  Input,
  Services,
  LayerError,
>(
  machine: AnyMachine<S, E, R, Input>,
  options: LawOptions<S, E, Input, Services, LayerError>,
  input: ScriptedRun<E> | GeneratedRun<E>,
  scheduler: OrderedScheduler,
) {
  const skip = new Set<Law>(options.skip);
  const scope = yield* Effect.scope;
  const buildServices = () => {
    const layer: Layer.Layer<Services, LayerError> =
      options.layer ?? (Layer.empty as unknown as Layer.Layer<Services>);
    return Layer.buildWithMemoMap(layer, Layer.makeMemoMapUnsafe(), scope);
  };
  const ambient = yield* Effect.context<Exclude<R, Services>>();
  const services = yield* buildServices();
  const actorContext = Context.merge(ambient, services) as unknown as Context.Context<R>;
  const modelContext = Context.merge(
    ambient,
    yield* buildServices(),
  ) as unknown as Context.Context<R>;
  const handles = new Map(
    graph(machine).states.map((state) => [
      state.tag,
      new Set<string>([...state.handles, ...state.postpones]),
    ]),
  );

  const violations: Violation[] = [];
  const report = (law: Law, detail: string) => {
    if (!skip.has(law)) violations.push(new Violation(law, detail));
  };

  // What the live actor did, written by its inspector and by its effects.
  const observed: Array<Observed<S, E>> = [];
  const startup: Array<{ readonly from: S; readonly to: S }> = [];
  const entries: Entry[] = [];
  const entryOf = new WeakMap<object, Entry>();
  const senderOf = new WeakMap<object, Entry>();
  const sent: E[] = [];
  const delivered = new Map<E, number>();
  let died: string | undefined;
  let stopped = false;

  /** A new object for each event, so the kit can follow that one event. */
  const mark = (event: E, sender?: Entry): E => {
    const own = copyPlain(event);
    sent.push(own);
    if (sender !== undefined) senderOf.set(own, sender);
    return own;
  };

  const onInspect = (inspected: InspectionEvent<S, E>): void | Effect.Effect<void> => {
    switch (inspected.type) {
      case "@machine.event": {
        const { event, state } = inspected;
        if (observed.length - checked > MAX_EVENTS_PER_MOVE) {
          violations.push(
            new Violation(
              "rest",
              `${state._tag}: more than ${MAX_EVENTS_PER_MOVE} events after one move`,
            ),
          );
          // The actor waits here, so the run can end.
          return Effect.never;
        }
        delivered.set(event, (delivered.get(event) ?? 0) + 1);
        if (stopped) report("final", `the stopped actor took ${showEvent(event)}`);
        const before = copyPlain(state);
        // The model runs beside the handler, so both read the same clock.
        return takeStep(machine, copyPlain(state), event).pipe(
          Effect.provideContext(modelContext),
          Effect.provideService(Owner, undefined),
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.map((model) => {
            observed.push({ event, state, before, model, transitions: [], outcome: undefined });
          }),
        );
      }
      case "@machine.transition": {
        // A copy: a later handler can change this state in place.
        const transition = { from: inspected.fromState, to: copyPlain(inspected.toState) };
        const current = observed.at(-1);
        if (current === undefined) startup.push(transition);
        else {
          current.transitions.push(transition);
          current.outcome = "transitioned";
        }
        return;
      }
      case "@machine.unhandled": {
        const current = observed.at(-1);
        if (current === undefined) return;
        current.outcome = "unhandled";
        if (inspected.reason === "rejected") current.outcome = "rejected";
        return;
      }
      case "@machine.error": {
        died = `${inspected.phase} in ${inspected.state._tag}: ${inspected.error.split("\n    at ")[0]}`;
        const current = observed.at(-1);
        if (current !== undefined && inspected.phase === "transition") current.outcome = "defect";
        return;
      }
      case "@machine.stop":
        stopped = true;
    }
  };

  /** The machine, with effects that report their start, their events and their fibers. */
  const watched = new Proxy(machine, {
    get: (target, key) => {
      if (key === "_findSpawnEffects") {
        return (stateTag: string) =>
          target._findSpawnEffects(stateTag).map((effect) => ({
            ...effect,
            handler: (context: Parameters<typeof effect.handler>[0]) => {
              let entry = entryOf.get(context.self);
              if (entry === undefined) {
                entry = { started: [], live: 0 };
                entryOf.set(context.self, entry);
                entries.push(entry);
              }
              const owner = entry;
              owner.started.push(effectName(effect));
              const self: MachineRef<E, S> = {
                ...context.self,
                send: (event) => context.self.send(mark(event, owner)),
                client: {
                  ...context.self.client,
                  send: (event) => context.self.client.send(mark(event, owner)),
                },
              };
              return Effect.suspend(() => {
                owner.live += 1;
                return Effect.ensuring(
                  Effect.provideContext(effect.handler({ ...context, self }), ownedBy(owner)),
                  Effect.sync(() => (owner.live -= 1)),
                );
              });
            },
          }));
      }
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value === "function") return value.bind(target);
      return value;
    },
  });

  // -------------------------------------------------------------------------
  // The model's account of the run
  // -------------------------------------------------------------------------

  const states: S[] = [];
  const taken: Array<Taken<S, E>> = [];
  let checked = 0;
  let entered = 0;
  /** The effects that the model starts, and the number of the entry that starts them. */
  const expected: Array<{ readonly entry: number; readonly effects: ReadonlyArray<string> }> = [];
  /** The model left the state of this entry. */
  const wasLeft = (entry: Entry): boolean => {
    const owner = expected[entries.indexOf(entry)];
    return owner !== undefined && owner.entry < entered;
  };
  const enter = (start: InitialStep<S, E>["start"]) => {
    entered += 1;
    if (start.length > 0) expected.push({ entry: entered, effects: start.map(effectName) });
  };
  const compare = (
    live: ReadonlyArray<{ readonly from: S; readonly to: S }>,
    model: InitialStep<S, E>["transitions"],
    where: string,
  ) => {
    const agrees =
      live.length === model.length &&
      live.every(({ to }, index) => same(to, model[index]?.newState));
    if (agrees) return;
    report(
      "step",
      `${where}: the actor went to ${show(live.map(({ to }) => to))}, Machine.step to ${show(model.map(({ newState }) => newState))}`,
    );
  };

  const first = yield* initialStep<S, E, R, Input>(machine, options).pipe(
    Effect.provideContext(modelContext),
  );

  const { stateSchema } = machine;
  const persist = Effect.fnUntraced(function* (state: S) {
    if (!isSerializable(stateSchema)) return;
    const text = Schema.fromJsonString(stateSchema as unknown as Schema.Codec<S>);
    const loaded = yield* Schema.encodeEffect(text)(state).pipe(
      Effect.flatMap(Schema.decodeEffect(text)),
      Effect.exit,
    );
    if (Exit.isFailure(loaded)) {
      report("persist", `${show(state)} does not go through JSON: ${Cause.pretty(loaded.cause)}`);
    } else if (!same(withoutFunctions(loaded.value), withoutFunctions(state))) {
      report("persist", `${show(state)} became ${show(loaded.value)} in JSON`);
    }
  });
  yield* persist(first.state);

  /** Check one event that the actor finished. */
  const checkEvent = Effect.fnUntraced(function* (current: Observed<S, E>) {
    const { before, event, state, transitions } = current;
    const where = `${before._tag} + ${showEvent(event)}`;
    if (!same(before, state)) {
      report("immutable", `${where}: ${show(before)} became ${show(state)} in place`);
    }
    const sender = senderOf.get(event);
    if (sender !== undefined && wasLeft(sender)) {
      report("stale", `${where}: the effect that sent the event belongs to a state that was left`);
    }
    if ((delivered.get(event) ?? 0) > 1) report("postpone", `${where}: the event arrived again`);
    if (current.outcome === "defect") return;
    const exit = yield* Fiber.await(current.model);
    if (Exit.isFailure(exit)) {
      report("step", `${where}: Machine.step died: ${Cause.pretty(exit.cause)}`);
      return;
    }
    const model = exit.value;
    taken.push({
      from: before,
      event,
      to: transitions.at(-1)?.to ?? before,
      outcome: current.outcome ?? model.outcome,
    });
    states.push(...transitions.map(({ to }) => to));
    for (const { to } of transitions) yield* persist(to);
    if (model.outcome === "stopped") {
      report("final", `${where}: the actor took the event in a final state`);
    } else if (model.outcome === "postponed") {
      report("postpone", `${where}: the actor took the event, but the state postpones it`);
    } else if (model.outcome !== current.outcome) {
      report("step", `${where}: the actor says ${current.outcome}, Machine.step ${model.outcome}`);
    } else compare(transitions, model.transitions, where);
    if (model.entered) enter(model.start);
  });

  /** Let every ready fiber run, then check what happened. */
  const settle = Effect.fnUntraced(function* () {
    yield* scheduler.settle;
    let busy = false;
    while (checked < observed.length) {
      const current = observed[checked];
      if (current === undefined || violations.length > 0) return;
      // Its handler waits on the clock or on a service.
      busy = current.outcome === undefined;
      if (busy) return;
      yield* checkEvent(current);
      checked += 1;
    }
    if (died !== undefined) {
      report("defect", died);
      return;
    }
    if (violations.length > 0) return;
    entries.forEach((entry, index) => {
      const effects = expected[index]?.effects ?? [];
      if (!same([...entry.started], [...effects])) {
        report(
          "effects",
          `entry ${index + 1} started ${show(entry.started)}, Machine.step says ${show(effects)}`,
        );
      }
      if ((stopped || wasLeft(entry)) && entry.live > 0) {
        report(
          "leak",
          `${entry.live} fibers of ${show(entry.started)} still run after the state was left`,
        );
      }
    });
    if (entries.length < expected.length) {
      report("effects", `the actor did not start ${show(expected.at(-1)?.effects)}`);
    }
    if (stopped) return;
    const tag = (states.at(-1) ?? first.state)._tag;
    for (const event of sent) {
      if (delivered.has(event) || machine._shouldPostpone(tag, event._tag)) continue;
      const sender = senderOf.get(event);
      if (sender !== undefined && wasLeft(sender)) continue;
      report("postpone", `${tag}: ${showEvent(event)} did not arrive`);
    }
  });

  // -------------------------------------------------------------------------
  // The run
  // -------------------------------------------------------------------------

  const script: Array<Script<E>[number]> = [];
  const root: Entry = { started: [], live: 0 };
  const drive = Effect.gen(function* () {
    const actor = yield* spawn<S, E, R, Input, unknown>(watched, {
      input: options.input as Input,
      hydrate: options.from,
      inspect: { onInspect },
    } as unknown as Parameters<typeof spawn<S, E, R, Input, unknown>>[1]).pipe(
      Effect.provideContext(ownedBy(root)),
    );
    yield* actor.start.pipe(Effect.exit);
    yield* scheduler.settle;
    states.push(...startup.map(({ from }) => from), first.state);
    compare(startup, first.transitions, "start");
    enter(first.start);
    yield* settle();

    /** Do all moves at one time, then let the machine come to rest. */
    const play = (moves: ReadonlyArray<E | number>) => {
      const [only, ...rest] = moves;
      if (only === undefined) return Effect.void;
      if (rest.length === 0) script.push(only);
      else script.push(moves);
      return Effect.forEach(
        moves,
        (move) => {
          if (typeof move === "number") return TestClock.adjust(move);
          return actor.send(mark(move));
        },
        { concurrency: moves.length, discard: true },
      ).pipe(Effect.andThen(settle()));
    };
    const over = () => violations.length > 0 || died !== undefined;

    if ("items" in input) {
      let moves: Array<E | number> = [];
      for (const { burst, move } of input.items) {
        if (typeof move === "number") moves.push(move);
        else {
          const handled = handles.get((yield* actor.snapshot)._tag);
          const chosen = move.find((event) => handled?.has(event._tag)) ?? move[0];
          if (chosen !== undefined) moves.push(chosen);
        }
        if (burst) continue;
        yield* play(moves);
        moves = [];
        if (over()) return;
      }
      yield* play(moves);
    } else {
      for (const item of input.script) {
        if (Array.isArray(item)) yield* play(item as ReadonlyArray<E | number>);
        else yield* play([item as E | number]);
        if (over()) return;
      }
    }
    if (over()) return;

    const last = yield* actor.snapshot;
    const model = states.at(-1) ?? first.state;
    if (checked === observed.length && !same(last, model)) {
      report("step", `the actor is in ${show(last)}, Machine.step in ${show(model)}`);
    }
    if (machine._isFinal(last._tag)) {
      const before = copyPlain(last);
      for (const event of script.flat()) {
        if (typeof event !== "number") yield* actor.send(mark(event as E));
      }
      yield* scheduler.settle;
      if (!same(before, yield* actor.snapshot)) {
        report(
          "final",
          `the stopped actor went from ${show(before)} to ${show(yield* actor.snapshot)}`,
        );
      }
    }
    yield* actor.stop;
    stopped = true;
    yield* settle();
    if (root.live > 0) report("leak", `${root.live} fibers of the actor still run after its stop`);
  });
  yield* Effect.provideContext(drive, actorContext);

  const run: MachineRun<S, E> = {
    script,
    states,
    taken,
    final: machine._isFinal((states.at(-1) ?? first.state)._tag),
  };
  const { check } = options;
  if (check !== undefined && violations.length === 0) {
    const exit = yield* Effect.suspend(() => {
      const result = check(run);
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- the kit reports any failure of a check
      if (Effect.isEffect(result)) return result;
      return Effect.void;
    }).pipe(Effect.provideContext(services), Effect.exit);
    if (Exit.isFailure(exit)) violations.push(new Violation("check", Cause.pretty(exit.cause)));
  }
  const [violation] = violations;
  return { run, violation };
});

/** One run in its own world: a new test clock, a new order of fibers and new services. */
const isolated = <S extends Tagged, E extends Tagged, R, Input, Services, LayerError>(
  machine: AnyMachine<S, E, R, Input>,
  options: LawOptions<S, E, Input, Services, LayerError>,
  input: ScriptedRun<E> | GeneratedRun<E>,
) =>
  Effect.suspend(() => {
    const scheduler = new OrderedScheduler(input.order ?? 0);
    return runMachine(machine, options, input, scheduler).pipe(
      Effect.scoped,
      Effect.provide(TestClock.layer(), { local: true }),
      Effect.provideService(Scheduler.Scheduler, scheduler),
    );
  });

/** The scripts with one move less, or with a burst as single moves. */
const simplerScripts = <E>(script: Script<E>): ReadonlyArray<Script<E>> =>
  script.flatMap((move, index) => {
    const before = script.slice(0, index);
    const after = script.slice(index + 1);
    const simpler: Array<Script<E>> = [[...before, ...after]];
    if (Array.isArray(move)) {
      const burst = move as ReadonlyArray<E | number>;
      simpler.push([...before, ...burst, ...after]);
      for (const skipped of burst.keys()) {
        simpler.push([...before, burst.filter((_, inner) => inner !== skipped), ...after]);
      }
    }
    return simpler;
  });

const describeFailure = <S extends Tagged, E extends Tagged>(failure: RunFailure<S, E>): string => {
  const { order, run, violation } = failure;
  let title = `The machine breaks the law "${violation.law}"`;
  if (violation.law === "check") title = "The check of the run failed";
  return [
    `${title}: ${violation.detail}`,
    `States: ${run.states.map((state) => state._tag).join(" -> ")}`,
    `Replay: run: { script: ${showScript(run.script)}, order: ${order} }`,
  ].join("\n");
};

// @effect-diagnostics missingPipeableSignature:off -- the machine is the subject, and options depend on its input
const assertLawsImpl = <
  S extends Tagged,
  E extends Tagged,
  R,
  Input,
  Services = never,
  LayerError = never,
>(
  machine: AnyMachine<S, E, R, Input>,
  options: LawOptions<S, E, Input, Services, LayerError> = {} as LawOptions<
    S,
    E,
    Input,
    Services,
    LayerError
  >,
): Effect.Effect<
  LawReport<S["_tag"], E["_tag"]>,
  AssertionError | LayerError,
  Exclude<R, Services>
> =>
  Effect.gen(function* () {
    const { stuckStates } = audit(machine);
    if (stuckStates.length > 0 && options.skip?.includes("stuck") !== true) {
      return yield* AssertionError.make({
        message: `The machine breaks the law "stuck": no way out of ${stuckStates.join(", ")}`,
      });
    }
    const visited = new Set<string>();
    const handled = new Set<string>();
    const attempt = (input: ScriptedRun<E> | GeneratedRun<E>) =>
      Effect.flatMap(isolated(machine, options, input), ({ run, violation }) => {
        if (violation !== undefined) {
          return Effect.fail(new RunFailure<S, E>({ violation, run, order: input.order ?? 0 }));
        }
        for (const state of run.states) visited.add(state._tag);
        for (const { event, outcome } of run.taken) {
          if (outcome === "transitioned") handled.add(event._tag);
        }
        return Effect.succeed(true);
      });

    const report = (failure: RunFailure<S, E>) =>
      AssertionError.make({ message: describeFailure(failure) });
    // The shrinker of `effect` visits each move once, so a move that a later cut makes useless
    // stays. Here every cut starts again from the first move.
    const minimize = Effect.fnUntraced(function* (first: RunFailure<S, E>) {
      let best = first;
      let candidates = simplerScripts(best.run.script);
      while (candidates.length > 0) {
        const [script, ...others] = candidates as [Script<E>, ...Array<Script<E>>];
        const failure = yield* Effect.flip(attempt({ script, order: best.order })).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        candidates = others;
        if (failure instanceof RunFailure && failure.violation.law === best.violation.law) {
          best = failure;
          candidates = simplerScripts(best.run.script);
        }
      }
      return best;
    });

    let count = 1;
    if (options.run !== undefined) {
      yield* attempt(options.run).pipe(
        Effect.mapError((error) => {
          if (error instanceof RunFailure) return report(error);
          return error;
        }),
      );
    } else {
      // The length of an array grows up to `size`.
      const settings = {
        runs: options.runs ?? 100,
        seed: options.seed,
        size: options.maxLength ?? MAX_LENGTH,
        maxShrinks: MAX_SHRINKS,
      };
      const result = yield* Arbitrary.checkEffect(runs(machine, options), attempt, settings);
      if (result._tag === "Falsified" && result.failure._tag === "PropertyError") {
        const { error } = result.failure;
        if (error instanceof RunFailure) return yield* report(yield* minimize(error));
        return yield* Effect.fail(error);
      }
      const problem = Arbitrary.formatCheckFailure(result);
      if (problem !== undefined) return yield* AssertionError.make({ message: problem });
      count = settings.runs;
    }
    const { events, states } = graph(machine);
    return {
      runs: count,
      unvisitedStates: states.map(({ tag }) => tag).filter((tag) => !visited.has(tag)),
      untakenEvents: events.filter((tag) => !handled.has(tag)),
    };
  });

/**
 * Check a machine against the laws of the kit, on generated runs of a live actor under a test
 * clock. It fails with a minimal script that breaks a law, and that script can be replayed.
 *
 * @example
 * ```ts
 * it.effect("holds the laws of a machine", () =>
 *   assertLaws(orderMachine, { layer: OrderApiTest, waits: [2500] }),
 * );
 * ```
 *
 * @example A property of your own, on the same runs
 * ```ts
 * assertLaws(orderMachine, {
 *   layer: OrderApiTest,
 *   check: ({ states }) => expect(states.filter(isPaid).length).toBeLessThan(2),
 * });
 * ```
 */
export const assertLaws: {
  <S extends Tagged, E extends Tagged, R, Services = never, LayerError = never>(
    machine: AnyMachine<S, E, R, void>,
    options?: LawOptions<S, E, void, Services, LayerError>,
  ): Effect.Effect<
    LawReport<S["_tag"], E["_tag"]>,
    AssertionError | LayerError,
    Exclude<R, Services>
  >;
  <S extends Tagged, E extends Tagged, R, Input, Services = never, LayerError = never>(
    machine: AnyMachine<S, E, R, Input>,
    options: LawOptions<S, E, Input, Services, LayerError>,
  ): Effect.Effect<
    LawReport<S["_tag"], E["_tag"]>,
    AssertionError | LayerError,
    Exclude<R, Services>
  >;
} = assertLawsImpl;
// @effect-diagnostics missingPipeableSignature:on
