/** The runtime cases that `core.ts` times and `allocations.ts` weighs. */
import { Effect, Schema } from "effect";

import { Event, Machine, State, simulate } from "../src/index.js";

const CounterState = State({
  Active: { count: Schema.Finite },
});

const CounterEvent = Event({
  Increment: {},
  Barrier: {},
});

const machine = Machine.make({
  state: CounterState,
  event: CounterEvent,
  initial: CounterState.Active({ count: 0 }),
})
  .on(CounterState.Active, CounterEvent.Increment, ({ state }) =>
    CounterState.Active({ count: state.count + 1 }),
  )
  .on(CounterState.Active, CounterEvent.Barrier, ({ state }) => state);

export interface Case {
  readonly name: string;
  readonly operations: number;
  /** Does `operations` operations and returns how many the machine saw. */
  readonly run: (operations: number) => Promise<number>;
}

const simulateEvents = (operations: number): Promise<number> =>
  Effect.runPromise(
    simulate(
      machine,
      Array.from({ length: operations }, () => CounterEvent.Increment),
    ).pipe(Effect.map((result) => result.finalState.count)),
  );

const sendEvents = (operations: number): Promise<number> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const actor = yield* Machine.spawn(machine);
      yield* actor.start;
      for (let index = 0; index < operations; index++) {
        yield* actor.send(CounterEvent.Increment);
      }
      yield* actor.call(CounterEvent.Barrier);
      const state = yield* actor.snapshot;
      yield* actor.stop;
      return state.count;
    }),
  );

const callEvents = (operations: number): Promise<number> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const actor = yield* Machine.spawn(machine);
      yield* actor.start;
      for (let index = 0; index < operations; index++) {
        yield* actor.call(CounterEvent.Increment);
      }
      const state = yield* actor.snapshot;
      yield* actor.stop;
      return state.count;
    }),
  );

// Each listener counts the states it gets; the result is the last count the first one saw.
const notifySubscribers =
  (listenerCount: number) =>
  (operations: number): Promise<number> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const actor = yield* Machine.spawn(machine);
        yield* actor.start;
        let lastCount = 0;
        const unsubscribes = Array.from({ length: listenerCount }, (_, listener) =>
          actor.subscribe((state) => {
            if (listener === 0) lastCount = state.count;
          }),
        );
        for (let index = 0; index < operations; index++) {
          yield* actor.send(CounterEvent.Increment);
        }
        yield* actor.call(CounterEvent.Barrier);
        for (const unsubscribe of unsubscribes) unsubscribe();
        yield* actor.stop;
        return lastCount;
      }),
    );

const subscribeAndUnsubscribe = (operations: number): Promise<number> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const actor = yield* Machine.spawn(machine);
      yield* actor.start;
      let pairs = 0;
      for (let index = 0; index < operations; index++) {
        actor.subscribe(() => {
          pairs -= 1;
        })();
        pairs += 1;
      }
      yield* actor.stop;
      return pairs;
    }),
  );

// The states and events of a large application machine: each `Next` closes the state's
// scope and enters another of the 40 states. No state has work of its own.
const ringSize = 40;
const RingState = State(
  Object.fromEntries(
    Array.from({ length: ringSize }, (_, index) => [`Step${index}`, { count: Schema.Finite }]),
  ),
);
const RingEvent = Event({ Next: {}, Barrier: {} });
const ringTags = Array.from({ length: ringSize }, (_, index) => `Step${index}`);
const ringMachine = Machine.make({
  state: RingState,
  event: RingEvent,
  initial: RingState["Step0"]!({ count: 0 }),
});
ringTags.forEach((tag, index) => {
  const next = RingState[ringTags[(index + 1) % ringSize]!]!;
  ringMachine
    .on(RingState[tag]!, RingEvent.Next, ({ state }) => next({ count: state.count + 1 }))
    .on(RingState[tag]!, RingEvent.Barrier, ({ state }) => state);
});

const crossFortyStates = (operations: number): Promise<number> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const actor = yield* Machine.spawn(ringMachine);
      yield* actor.start;
      for (let index = 0; index < operations; index++) yield* actor.send(RingEvent.Next);
      yield* actor.call(RingEvent.Barrier);
      const state = yield* actor.snapshot;
      yield* actor.stop;
      return state.count;
    }),
  );

const TaskState = State({
  Loading: { count: Schema.Finite },
  Done: { count: Schema.Finite },
});
const TaskEvent = Event({ Loaded: { count: Schema.Finite } });

/** One round trip: enter the state, run the task, take its event, leave the state. */
const runTasks = (operations: number): Promise<number> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const actor = yield* Machine.spawn(
        Machine.make({
          state: TaskState,
          event: TaskEvent,
          initial: TaskState.Loading({ count: 0 }),
        })
          .task(TaskState.Loading, ({ state }) => Effect.succeed(state.count + 1), {
            onSuccess: (count) => TaskEvent.Loaded({ count }),
          })
          .reenterWhen(
            TaskState.Loading,
            TaskEvent.Loaded,
            ({ event }) => event.count < operations,
            ({ event }) => TaskState.Loading({ count: event.count }),
          )
          .on(TaskState.Loading, TaskEvent.Loaded, ({ event }) =>
            TaskState.Done({ count: event.count }),
          )
          .final(TaskState.Done),
      );
      yield* actor.start;
      const state = yield* actor.awaitFinal;
      return state.count;
    }),
  );

/** Every actor lives at the same time: all start before the first one stops. */
const spawnAndStop = (operations: number): Promise<number> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const actors = yield* Effect.replicateEffect(
        Effect.tap(Machine.spawn(machine), (actor) => actor.start),
        operations,
      );
      for (const actor of actors) yield* actor.stop;
      return actors.length;
    }),
  );

export const cases: ReadonlyArray<Case> = [
  { name: "simulate", operations: 250_000, run: simulateEvents },
  { name: "actor-send", operations: 50_000, run: sendEvents },
  { name: "actor-call", operations: 10_000, run: callEvents },
  { name: "actor-send-1-subscribers", operations: 50_000, run: notifySubscribers(1) },
  { name: "actor-send-8-subscribers", operations: 50_000, run: notifySubscribers(8) },
  { name: "subscribe-unsubscribe", operations: 10_000, run: subscribeAndUnsubscribe },
  { name: "forty-state-send", operations: 20_000, run: crossFortyStates },
  { name: "task-round-trip", operations: 10_000, run: runTasks },
  { name: "spawn-start-stop", operations: 1_000, run: spawnAndStop },
];
