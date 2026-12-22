// The kit must be red on a machine that breaks a law, and green on machines that hold them.
import { Context, Effect, Layer, Ref, Schema } from "effect";
import { describe, expect, it } from "effect-bun-test";

import { Event, Machine, State } from "../src/index.js";
import { assertLaws, runs } from "../src/testing/index.js";

const DoorState = State({ Closed: { opened: Schema.Finite }, Open: { opened: Schema.Finite } });
const DoorEvent = Event({ Open: {}, Close: {} });
const door = () =>
  Machine.make({ state: DoorState, event: DoorEvent, initial: DoorState.Closed({ opened: 0 }) });

class Counter extends Context.Service<Counter, { readonly next: () => number }>()(
  "effect-machine/test/laws.test/Counter",
) {}

/** The message of the failure, or an empty text when every law holds. */
const failure = <A, E extends { readonly message: string }, R>(checked: Effect.Effect<A, E, R>) =>
  Effect.match(checked, { onFailure: (error) => error.message, onSuccess: () => "" });

const okDoor = () =>
  door()
    .on(DoorState.Closed, DoorEvent.Open, ({ state }) =>
      DoorState.Open({ opened: state.opened + 1 }),
    )
    .on(DoorState.Open, DoorEvent.Close, ({ state }) => DoorState.Closed(state));

describe("assertLaws on a broken machine", () => {
  it.effect("finds a handler that reads outside state", () =>
    Effect.gen(function* () {
      let count = 0;
      const broken = door()
        .on(DoorState.Closed, DoorEvent.Open, () => DoorState.Open({ opened: ++count }))
        .on(DoorState.Open, DoorEvent.Close, ({ state }) => DoorState.Closed(state));
      const message = yield* failure(assertLaws(broken));
      expect(message).toContain('the law "step": Closed + Event.Open');
      expect(message).toContain("run: { script: [Event.Open], order: 0 }");
    }),
  );

  it.effect("finds a fiber that runs after its state was left", () =>
    Effect.gen(function* () {
      const broken = okDoor().spawn(DoorState.Open, () => Effect.forkDetach(Effect.never));
      const message = yield* failure(assertLaws(broken));
      expect(message).toContain('the law "leak": 1 fibers of');
      expect(message).toContain("run: { script: [Event.Open");
    }),
  );

  it.effect("finds a handler that changes the state in place", () =>
    Effect.gen(function* () {
      const broken = okDoor().on(DoorState.Open, DoorEvent.Open, ({ state }) => {
        Object.assign(state, { opened: state.opened + 1 });
        return state;
      });
      const message = yield* failure(assertLaws(broken));
      expect(message).toContain('the law "immutable": Open + Event.Open');
    }),
  );

  it.effect("finds an event that makes the actor die", () =>
    Effect.gen(function* () {
      const broken = okDoor().on(DoorState.Open, DoorEvent.Open, () => Effect.die("jammed"));
      const checked = assertLaws(broken, {});
      const message = yield* failure(checked);
      expect(message).toContain("jammed");
      expect(message).toContain("run: { script: [Event.Open, Event.Open], order: 0 }");
      expect(yield* failure(assertLaws(broken, { skip: ["defect"] }))).toBe("");
    }),
  );

  it.effect("finds the same shortest script from every seed", () =>
    Effect.gen(function* () {
      const broken = okDoor().on(DoorState.Open, DoorEvent.Open, () => Effect.die("jammed"));
      for (let seed = 1; seed <= 25; seed++) {
        const message = yield* failure(assertLaws(broken, { seed }));
        expect(message).toContain("run: { script: [Event.Open, Event.Open], order: 0 }");
      }
    }),
  );

  it.effect("finds a machine that sends itself events for ever", () =>
    Effect.gen(function* () {
      const broken = okDoor()
        .spawn(DoorState.Open, ({ self }) => self.send(DoorEvent.Close))
        .spawn(DoorState.Closed, ({ self }) => self.send(DoorEvent.Open));
      const message = yield* failure(assertLaws(broken, { runs: 1 }));
      expect(message).toContain('the law "rest"');
      expect(message).toContain("script: []");
    }),
  );

  it.effect("finds a state with no way out", () =>
    Effect.gen(function* () {
      const broken = door().on(DoorState.Closed, DoorEvent.Open, ({ state }) =>
        DoorState.Open(state),
      );
      expect(yield* failure(assertLaws(broken))).toContain('law "stuck": no way out of Open');
    }),
  );
});

describe("assertLaws on a good machine", () => {
  it.effect("accepts a machine that stops", () =>
    assertLaws(
      door()
        .on(DoorState.Closed, DoorEvent.Open, ({ state }) => DoorState.Open(state))
        .onAny(DoorEvent.Close, ({ state }) => DoorState.Closed({ opened: state.opened + 1 }))
        .final(DoorState.Open),
      {},
    ),
  );

  it.effect("accepts a machine and says what the runs covered", () =>
    Effect.gen(function* () {
      expect(yield* assertLaws(okDoor())).toEqual({
        runs: 100,
        unvisitedStates: [],
        untakenEvents: [],
      });
    }),
  );
});

// A machine with a task that uses a service, a timeout, a re-entry, postponed events and a final
// state.
class Api extends Context.Service<
  Api,
  { readonly save: (id: number) => Effect.Effect<number, "down"> }
>()("effect-machine/test/laws.test/Api") {}
// A fake that keeps state: the kit must give the model its own.
const ApiFake = Layer.effect(
  Api,
  Effect.map(Ref.make(0), (calls) =>
    Api.of({
      save: (id) =>
        Ref.updateAndGet(calls, (n) => n + 1).pipe(
          Effect.delay(50),
          Effect.flatMap((n) => {
            if (n % 2 === 0) return Effect.fail("down" as const);
            return Effect.succeed(id + n);
          }),
        ),
    }),
  ),
);
const JobState = State({
  Idle: {},
  Saving: { id: Schema.Finite },
  Retry: { id: Schema.Finite },
  Saved: { receipt: Schema.Finite, notes: Schema.Finite },
  Done: {},
});
const JobEvent = Event({
  Save: { id: Schema.Literals([1, 2]) },
  Saved: { receipt: Schema.Finite },
  Failed: {},
  Again: {},
  Close: {},
  Note: { text: Schema.String },
});
const job = () =>
  Machine.make({ state: JobState, event: JobEvent, initial: JobState.Idle })
    .on(JobState.Idle, JobEvent.Save, ({ event }) => JobState.Saving({ id: event.id }))
    .reenter(JobState.Saving, JobEvent.Save, ({ event }) => JobState.Saving({ id: event.id }))
    .task(JobState.Saving, ({ state }) => Effect.flatMap(Api, (api) => api.save(state.id)), {
      name: "save",
      onSuccess: (receipt) => JobEvent.Saved({ receipt }),
      onFailure: () => JobEvent.Failed,
    })
    .on(JobState.Saving, JobEvent.Saved, ({ event }) =>
      JobState.Saved({ receipt: event.receipt, notes: 0 }),
    )
    .postpone(JobState.Saving, JobEvent.Note)
    .on(JobState.Saved, JobEvent.Note, ({ state }) =>
      JobState.Saved({ ...state, notes: state.notes + 1 }),
    )
    .on(JobState.Saving, JobEvent.Failed, ({ state }) => JobState.Retry({ id: state.id }))
    .timeout(JobState.Retry, { duration: 200, event: JobEvent.Again })
    .on(JobState.Retry, JobEvent.Again, ({ state }) => JobState.Saving({ id: state.id }))
    .postpone(JobState.Saving, JobEvent.Close)
    .postpone(JobState.Retry, JobEvent.Close)
    .on([JobState.Idle, JobState.Saved], JobEvent.Close, () => JobState.Done)
    .on(JobState.Saved, JobEvent.Save, ({ event }) => JobState.Saving({ id: event.id }))
    .final(JobState.Done);
const jobOptions = { layer: ApiFake, waits: [25, 50, 200] };

describe("assertLaws on a machine with every kind of work", () => {
  it.effect("holds, and covers every state and event", () =>
    Effect.gen(function* () {
      const report = yield* assertLaws(job(), {
        ...jobOptions,
        events: [
          JobEvent.Save({ id: 1 }),
          JobEvent.Save({ id: 2 }),
          JobEvent.Note({ text: "a" }),
          JobEvent.Close,
        ],
        seed: 1,
      });
      expect(report).toEqual({ runs: 100, unvisitedStates: [], untakenEvents: [] });
    }),
  );
  it.effect("holds for generated events", () => assertLaws(job(), jobOptions));

  it.effect("gives the model its own services, so a handler can use a fake with state", () => {
    const counting = door()
      .on(DoorState.Closed, DoorEvent.Open, () =>
        Effect.map(Counter, (counter) => DoorState.Open({ opened: counter.next() })),
      )
      .on(DoorState.Open, DoorEvent.Close, ({ state }) => DoorState.Closed(state));
    const layer = Layer.sync(Counter, () => {
      let count = 0;
      return Counter.of({ next: () => ++count });
    });
    return assertLaws(counting, { layer });
  });
});
void runs;

describe("the runs", () => {
  it.effect("replays the script of a failure", () =>
    Effect.gen(function* () {
      const seen: string[] = [];
      const script = [[JobEvent.Save({ id: 1 }), 50, JobEvent.Save({ id: 2 })], 200, 50];
      yield* assertLaws(job(), {
        ...jobOptions,
        run: { script },
        check: (run) => {
          seen.push(...run.states.map((state) => state._tag));
          expect(run.script).toEqual(script);
        },
      });
      expect(seen).toEqual(["Idle", "Saving", "Saving", "Saved"]);
    }),
  );

  it.effect("gives the check of a run the services of the actor, and shrinks its failure", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 40; seed++) {
        const message = yield* failure(
          assertLaws(job(), {
            ...jobOptions,
            seed,
            check: ({ states }) =>
              Effect.flatMap(Api, (api) =>
                Effect.sync(() => {
                  expect(api.save).toBeFunction();
                  expect(states.map((state) => state._tag)).not.toContain("Saved");
                }),
              ),
          }),
        );
        expect(message).toContain("The check of the run failed");
        expect(message).toContain("States: Idle -> Saving -> Saved");
      }
    }),
  );

  it.effect.prop("are inputs for it.effect.prop", { run: runs(okDoor()) }, ({ run }) =>
    assertLaws(okDoor(), { run }),
  );
});
