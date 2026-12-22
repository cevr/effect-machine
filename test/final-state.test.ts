import { describe, expect, it } from "effect-bun-test";
import { Effect, Schema } from "effect";

import { Event, Machine, State } from "../src/index.js";

const S = State({ Idle: {}, Busy: { id: Schema.String }, Done: { id: Schema.String }, Quit: {} });
const E = Event({ Finish: {}, Cancel: {} });

const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
});

/** Never called: the compiler is the check. */
export const finalStateTypes = () => {
  const machine = Machine.make({ state: S, event: E, initial: S.Idle })
    .on(S.Idle, E.Finish, () => S.Done({ id: "" }))
    .final(S.Done, ({ state }) => state.id)
    .final(S.Quit);
  // @ts-expect-error - a final state has no transitions
  machine.on(S.Done, E.Cancel, () => S.Idle);
  // @ts-expect-error - also a final state without fields
  machine.on(S.Quit, E.Cancel, () => S.Idle);
  // @ts-expect-error - also in a list
  machine.on([S.Idle, S.Done], E.Cancel, () => S.Idle);
  machine.when(
    // @ts-expect-error - a final state has no guarded transitions
    S.Done,
    E.Cancel,
    () => true,
    () => S.Idle,
  );
  // @ts-expect-error - a final state cannot be entered again
  machine.reenter(S.Done, E.Cancel, () => S.Idle);
  // @ts-expect-error - a final state has no eventless transitions
  machine.immediate(S.Done, () => S.Idle);
  // @ts-expect-error - a final state runs no effects
  machine.spawn(S.Done, () => Effect.void);
  // @ts-expect-error - also in a list
  machine.spawn([S.Done], () => Effect.void);
  // @ts-expect-error - a final state runs no tasks
  machine.task(S.Done, () => Effect.void, { onSuccess: () => E.Cancel });
  // @ts-expect-error - a final state has no timers
  machine.timeout(S.Done, { duration: 1, event: E.Cancel });
  // @ts-expect-error - a final state handles no later event
  machine.postpone(S.Done, E.Cancel);
  // @ts-expect-error - a final state has no scope of transitions
  machine.from(S.Done, (scope) => scope.on(E.Cancel, () => S.Idle));

  // Every other state takes handlers after `.final`, and each call keeps the final tags.
  const more = machine
    .on([S.Idle, S.Busy], E.Cancel, () => S.Quit)
    .task(S.Busy, () => Effect.void, { onSuccess: () => E.Finish })
    .onAny(E.Finish, () => S.Quit);
  // @ts-expect-error - `Done` is still final
  more.spawn(S.Done, () => Effect.void);

  // A function that takes any machine takes one with final states.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any schema, input and output
  const anyMachine = <R>(
    input: Machine.Machine<typeof S.Type, typeof E.Type, R, any, any, any, any>,
  ) => input;
  return anyMachine(more);
};

describe("a final state", () => {
  // The runtime does not trust the types.
  const makeMachine = (started: Array<string>, initial: typeof S.Type) =>
    Machine.make({ state: S, event: E, initial })
      .on(S.Idle, E.Finish, () => S.Done({ id: "a" }))
      .final(S.Done)
      // @ts-expect-error - a final state runs no effects
      .spawn(S.Done, () => Effect.sync(() => started.push("spawn")))
      // @ts-expect-error - a final state runs no tasks
      .task(S.Done, () => Effect.sync(() => started.push("task")), { onSuccess: () => E.Cancel });

  it.scopedLive("starts no effect when a transition enters it", () =>
    Effect.gen(function* () {
      const started: Array<string> = [];
      const actor = yield* Machine.spawn(makeMachine(started, S.Idle));
      yield* actor.start;
      yield* actor.send(E.Finish);
      yield* actor.awaitFinal;
      yield* settle;
      expect(started).toEqual([]);
      expect(yield* actor.snapshot).toEqual(S.Done({ id: "a" }));
    }),
  );

  it.scopedLive("starts no effect when the machine starts in it", () =>
    Effect.gen(function* () {
      const started: Array<string> = [];
      const actor = yield* Machine.spawn(makeMachine(started, S.Done({ id: "b" })));
      yield* actor.start;
      yield* actor.awaitFinal;
      yield* settle;
      expect(started).toEqual([]);
    }),
  );

  it.effect("does not take a state that has handlers", () =>
    Effect.sync(() => {
      const machine = () => Machine.make({ state: S, event: E, initial: S.Idle });
      const builds = {
        on: () =>
          machine()
            .on([S.Idle, S.Done], E.Cancel, () => S.Quit)
            .final(S.Done),
        immediate: () =>
          machine()
            .immediate(S.Done, () => S.Quit)
            .final(S.Done),
        spawn: () =>
          machine()
            .spawn(S.Done, () => Effect.void)
            .final(S.Done),
        postpone: () => machine().postpone(S.Done, E.Cancel).final(S.Done),
      };
      for (const [method, build] of Object.entries(builds)) {
        expect(build, method).toThrow('"Done" is final, but it has handlers');
      }
      // A wildcard is not a handler of the final state.
      machine()
        .onAny(E.Cancel, () => S.Quit)
        .final(S.Quit);
    }),
  );
});
