// @effect-diagnostics strictEffectProvide:off - tests are entry points
// The model law: a fold of `Machine.step` over generated events writes the same states as the
// live actor. The model starts, fires and stops timers only as the step's effects say, so the
// law covers the description of the effects too.
import { Arbitrary, Deferred, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, yieldFibers } from "effect-bun-test";

import { Event, Machine, State, type MachineType } from "../src/index.js";

interface Tagged {
  readonly _tag: string;
}

/** One input of a run: an event from outside, or time that passes. */
type Input<E> = { readonly event: E } | { readonly wait: number };

/** A state effect that ends with an event after `delay` ms: what the model knows of its clock. */
interface Timer<S, E> {
  readonly state: S extends Tagged ? S["_tag"] : never;
  readonly name: string;
  readonly delay: number;
  readonly fires: (state: S) => E;
}

const inputs = <E>(event: Schema.Schema<E>, waits: ReadonlyArray<number>) => {
  const wait = Schema.Struct({ wait: Schema.Literals(waits) });
  const input = Schema.Union([Schema.Struct({ event }), wait]);
  return Arbitrary.array(Arbitrary.schema(input), { maxLength: 25 });
};

/** Every state that the model writes, by a fold of `Machine.step`. No fibers, no clock. */
const runModel = <S extends Tagged, E extends Tagged>(
  machine: MachineType<S, E, never, any, any, void, any>,
  timers: ReadonlyArray<Timer<S, E>>,
  events: ReadonlyArray<Input<E>>,
) =>
  Effect.gen(function* () {
    const first = yield* Machine.initialStep(machine);
    let state = first.state;
    const written: S[] = [state];
    let now = 0;
    let running: Array<{ readonly at: number; readonly name: string; readonly event: E }> = [];
    const started = (step: {
      readonly state: S;
      readonly start: ReadonlyArray<Machine.StateEffect<string>>;
    }) =>
      step.start.map((effect) => {
        const timer = timers.find((t) => t.state === effect.state && t.name === effect.name);
        if (timer === undefined)
          return expect.unreachable(`unknown effect ${effect.state}/${effect.name}`);
        return { at: now + timer.delay, name: timer.name, event: timer.fires(step.state) };
      });
    running = started(first);
    const take = (event: E) =>
      Effect.gen(function* () {
        const step = yield* Machine.step(machine, state, event);
        if (step.outcome === "transitioned") written.push(step.state);
        state = step.state;
        const stopped = new Set(step.stop.map((effect) => effect.name));
        running = [...running.filter((timer) => !stopped.has(timer.name)), ...started(step)];
      });
    for (const input of events) {
      if ("event" in input) {
        yield* take(input.event);
        continue;
      }
      const end = now + input.wait;
      while (true) {
        const next = running.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        now = next.at;
        running = running.filter((timer) => timer !== next);
        yield* take(next.event);
      }
      now = end;
    }
    return written;
  });

/** Every state that a live actor writes for the same inputs, under the test clock. */
const runActor = <S extends Tagged, E extends Tagged>(
  machine: MachineType<S, E, never, any, any, void, any>,
  events: ReadonlyArray<Input<E>>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const written: S[] = [];
      const actor = yield* Machine.spawn(machine);
      yield* actor.start;
      written.push(yield* actor.snapshot);
      const unsubscribe = actor.client.subscribe((state) => written.push(state));
      for (const input of events) {
        if ("event" in input) yield* actor.send(input.event);
        else yield* TestClock.adjust(input.wait);
        yield* yieldFibers;
      }
      unsubscribe();
      yield* actor.stop;
      return written;
    }),
  );

// ---------------------------------------------------------------------------
// 1. Guards, an effectful guard, an eventless transition and a task
// ---------------------------------------------------------------------------

const Code = Schema.Literals([1, 2, 3, 4]);
const DoorState = State({
  Closed: { tries: Schema.Finite },
  Checking: { code: Code, tries: Schema.Finite },
  Open: { code: Code },
  Alarm: {},
});
const DoorEvent = Event({
  Enter: { code: Code },
  Checked: { code: Code },
  Close: {},
  Reset: {},
});
const makeDoor = () =>
  Machine.make({ state: DoorState, event: DoorEvent, initial: DoorState.Closed({ tries: 0 }) })
    .on(DoorState.Closed, DoorEvent.Enter, ({ state, event }) =>
      DoorState.Checking({ code: event.code, tries: state.tries + 1 }),
    )
    .when(
      DoorState.Checking,
      DoorEvent.Checked,
      ({ event }) => event.code % 2 === 0,
      ({ event }) => DoorState.Open({ code: event.code }),
    )
    .on(DoorState.Checking, DoorEvent.Checked, ({ state }) =>
      Effect.succeed(DoorState.Closed({ tries: state.tries })),
    )
    .when(
      DoorState.Open,
      DoorEvent.Close,
      ({ state }) => Effect.succeed(state.code !== 4),
      () => DoorState.Closed({ tries: 0 }),
    )
    .immediateWhen(
      DoorState.Closed,
      ({ state }) => state.tries >= 3,
      () => DoorState.Alarm,
    )
    .on(DoorState.Alarm, DoorEvent.Reset, () => DoorState.Closed({ tries: 0 }))
    .task(DoorState.Checking, ({ state }) => Effect.sleep(100).pipe(Effect.as(state.code)), {
      name: "check",
      onSuccess: (code) => DoorEvent.Checked({ code }),
    });
const doorTimers: ReadonlyArray<Timer<typeof DoorState.Type, typeof DoorEvent.Type>> = [
  {
    state: "Checking",
    name: "check",
    delay: 100,
    fires: (state) => {
      if (state._tag !== "Checking") return DoorEvent.Reset;
      return DoorEvent.Checked({ code: state.code });
    },
  },
];

// ---------------------------------------------------------------------------
// 2. Re-entry and a timeout
// ---------------------------------------------------------------------------

const IdleState = State({ Active: { taps: Schema.Finite }, Prompt: {}, Ended: {} });
const IdleEvent = Event({ Tap: {}, Peek: {}, Expire: {}, Restart: {} });
const makeIdle = () =>
  Machine.make({ state: IdleState, event: IdleEvent, initial: IdleState.Active({ taps: 0 }) })
    .reenter(IdleState.Active, IdleEvent.Tap, ({ state }) =>
      IdleState.Active({ taps: state.taps + 1 }),
    )
    .on(IdleState.Active, IdleEvent.Peek, ({ state }) => IdleState.Active({ taps: state.taps }))
    .on(IdleState.Active, IdleEvent.Expire, () => IdleState.Prompt)
    .on(IdleState.Prompt, IdleEvent.Tap, () => IdleState.Active({ taps: 0 }))
    .on(IdleState.Prompt, IdleEvent.Expire, () => IdleState.Ended)
    .on(IdleState.Ended, IdleEvent.Restart, () => IdleState.Active({ taps: 0 }))
    .timeout(IdleState.Active, { duration: 300, event: IdleEvent.Expire })
    .timeout(IdleState.Prompt, { duration: 100, event: IdleEvent.Expire });
const idleTimers: ReadonlyArray<Timer<typeof IdleState.Type, typeof IdleEvent.Type>> = [
  { state: "Active", name: "$timeout:Active", delay: 300, fires: () => IdleEvent.Expire },
  { state: "Prompt", name: "$timeout:Prompt", delay: 100, fires: () => IdleEvent.Expire },
];

// ---------------------------------------------------------------------------
// 3. Final states
// ---------------------------------------------------------------------------

const JobState = State({ Queued: {}, Running: { left: Schema.Finite }, Done: {}, Failed: {} });
const JobEvent = Event({ Start: { size: Schema.Literals([1, 2, 3]) }, Work: {}, Fail: {} });
const makeJob = () =>
  Machine.make({ state: JobState, event: JobEvent, initial: JobState.Queued })
    .final(JobState.Done)
    .final(JobState.Failed)
    .on(JobState.Queued, JobEvent.Start, ({ event }) => JobState.Running({ left: event.size }))
    .when(
      JobState.Running,
      JobEvent.Work,
      ({ state }) => state.left <= 1,
      () => JobState.Done,
    )
    .on(JobState.Running, JobEvent.Work, ({ state }) => JobState.Running({ left: state.left - 1 }))
    .onAny(JobEvent.Fail, () => JobState.Failed);

const RUNS = { arbitrary: { runs: 200 } };

describe("Machine.step is the model of the actor", () => {
  it.effect.prop(
    "guards, an eventless transition and a task",
    {
      events: inputs(DoorEvent, [50, 100]),
    },
    ({ events }) =>
      Effect.gen(function* () {
        const live = yield* runActor(makeDoor(), events);
        expect(yield* runModel(makeDoor(), doorTimers, events)).toEqual(live);
      }),
    RUNS,
  );

  it.effect.prop(
    "re-entry and a timeout",
    {
      events: inputs(IdleEvent, [50, 100, 250, 300]),
    },
    ({ events }) =>
      Effect.gen(function* () {
        const live = yield* runActor(makeIdle(), events);
        expect(yield* runModel(makeIdle(), idleTimers, events)).toEqual(live);
      }),
    RUNS,
  );

  it.effect.prop(
    "final states",
    {
      events: inputs(JobEvent, [50]),
    },
    ({ events }) =>
      Effect.gen(function* () {
        const live = yield* runActor(makeJob(), events);
        expect(yield* runModel(makeJob(), [], events)).toEqual(live);
      }),
    RUNS,
  );
});

describe("Machine.step", () => {
  it.effect("describes the effects that an event stops and starts", () =>
    Effect.gen(function* () {
      const machine = makeIdle();
      const active = IdleState.Active({ taps: 0 });
      const timer = { state: "Active", method: "timeout", name: "$timeout:Active" };
      const tap = yield* Machine.step(machine, active, IdleEvent.Tap);
      expect(tap).toMatchObject({
        outcome: "transitioned",
        entered: true,
        final: false,
        stop: [timer],
        start: [timer],
      });
      const peek = yield* Machine.step(machine, active, IdleEvent.Peek);
      expect(peek).toMatchObject({ outcome: "transitioned", entered: false, stop: [], start: [] });
      const expire = yield* Machine.step(machine, active, IdleEvent.Expire);
      expect(expire.stop.map((effect) => effect.state)).toEqual(["Active"]);
      expect(expire.start.map((effect) => effect.state)).toEqual(["Prompt"]);
    }),
  );

  it.effect("says why a state did not take an event", () =>
    Effect.gen(function* () {
      const door = makeDoor().postpone(DoorState.Checking, DoorEvent.Close);
      const open = DoorState.Open({ code: 4 });
      const checking = DoorState.Checking({ code: 1, tries: 1 });
      const outcome = (state: typeof DoorState.Type, event: typeof DoorEvent.Type) =>
        Effect.map(Machine.step(door, state, event), (step) => step.outcome);
      expect(yield* outcome(open, DoorEvent.Reset)).toBe("unhandled");
      expect(yield* outcome(open, DoorEvent.Close)).toBe("rejected");
      expect(yield* outcome(checking, DoorEvent.Close)).toBe("postponed");
      const stopped = yield* Machine.step(makeJob(), JobState.Done, JobEvent.Fail);
      expect(stopped).toMatchObject({ outcome: "stopped", final: true, state: JobState.Done });
    }),
  );

  it.effect("reports a state that an eventless transition passes", () =>
    Effect.gen(function* () {
      const third = DoorState.Checking({ code: 1, tries: 3 });
      const step = yield* Machine.step(makeDoor(), third, DoorEvent.Checked({ code: 1 }));
      expect(step.transitions.map((t) => [t.previousState._tag, t.newState._tag])).toEqual([
        ["Checking", "Closed"],
        ["Closed", "Alarm"],
      ]);
      expect(step.state).toBe(DoorState.Alarm);
    }),
  );

  it.effect("runs no effect", () =>
    Effect.gen(function* () {
      const ran = yield* Deferred.make<void>();
      const machine = Machine.make({
        state: JobState,
        event: JobEvent,
        initial: JobState.Queued,
      })
        .on(JobState.Queued, JobEvent.Work, () => JobState.Running({ left: 1 }))
        .spawn([JobState.Queued, JobState.Running], () => Deferred.succeed(ran, undefined));
      const first = Machine.initialStepSync(machine);
      expect(first.start).toEqual([{ state: "Queued", method: "spawn", name: undefined }]);
      Machine.stepSync(machine, first.state, JobEvent.Work);
      yield* yieldFibers;
      expect(yield* Deferred.isDone(ran)).toBe(false);
    }),
  );

  it.effect("has a synchronous form for a machine without effects in its transitions", () =>
    Effect.sync(() => {
      const door = makeDoor();
      const closed = DoorState.Closed({ tries: 0 });
      expect(Machine.stepSync(door, closed, DoorEvent.Enter({ code: 2 })).state).toEqual(
        DoorState.Checking({ code: 2, tries: 1 }),
      );
      const open = DoorState.Open({ code: 1 });
      expect(() => Machine.stepSync(door, open, DoorEvent.Close)).toThrow("Machine.step");
      const broken = Machine.make({
        state: JobState,
        event: JobEvent,
        initial: JobState.Queued,
      }).on(JobState.Queued, JobEvent.Work, () => Effect.runSync(Effect.die(new Error("boom"))));
      expect(() => Machine.stepSync(broken, JobState.Queued, JobEvent.Work)).toThrow("boom");
    }),
  );
});
