// @effect-diagnostics strictEffectProvide:off - tests are entry points
import { Context, Deferred, Effect, Layer, Result, Schema } from "effect";
import { describe, expect, it, yieldFibers } from "effect-bun-test";

import { Event, Machine, State } from "../src/index.js";
import type { ActorRef } from "../src/index.js";
import { assertLaws } from "../src/testing/index.js";

class CardError extends Schema.TaggedError<CardError>()("CardError", {
  reason: Schema.String,
}) {}

class Cards extends Context.Service<
  Cards,
  { readonly apply: (code: string) => Effect.Effect<number, CardError> }
>()("effect-machine/test/invoke.test/Cards") {}

class Audit extends Context.Service<Audit, { readonly log: Effect.Effect<void> }>()(
  "effect-machine/test/invoke.test/Audit",
) {}
class Clerk extends Context.Service<Clerk, { readonly call: Effect.Effect<void> }>()(
  "effect-machine/test/invoke.test/Clerk",
) {}

const S = State({
  Idle: {},
  Applying: { code: Schema.String, taps: Schema.Finite },
  Applied: { balance: Schema.Finite, taps: Schema.Finite },
  Failed: { reason: Schema.String },
});
// No event for the end of the call.
const E = Event({ Apply: { code: Schema.String }, Tap: {}, Cancel: {} });

const applyCard = ({ state }: { readonly state: { readonly code: string } }) =>
  Effect.flatMap(Cards, (cards) => cards.apply(state.code));

const makeMachine = () =>
  Machine.make({ state: S, event: E, initial: S.Idle })
    .on(S.Idle, E.Apply, ({ event }) => S.Applying({ code: event.code, taps: 0 }))
    .on(S.Applying, E.Tap, ({ state }) => S.Applying.with(state, { taps: state.taps + 1 }))
    .on(S.Applying, E.Cancel, () => S.Idle)
    .on([S.Applied, S.Failed], E.Cancel, () => S.Idle)
    .invoke(S.Applying, applyCard, {
      onSuccess: ({ state, value }) => S.Applied.with(state, { balance: value }),
      onFailure: ({ error }) => S.Failed({ reason: error.reason }),
    });

const controlled = Effect.gen(function* () {
  const answer = yield* Deferred.make<number, CardError>();
  const actor = yield* Machine.spawn(makeMachine()).pipe(
    Effect.provideService(
      Cards,
      Cards.of({
        apply: (code) => {
          if (code === "b") return Effect.never;
          return Effect.uninterruptible(Deferred.await(answer));
        },
      }),
    ),
  );
  yield* actor.start;
  yield* actor.call(E.Apply({ code: "a" }));
  return { actor, answer };
});

describe("invoke", () => {
  it.scopedLive("goes to a state with the state as it is now, not as it was at entry", () =>
    Effect.gen(function* () {
      const { actor, answer } = yield* controlled;
      yield* actor.call(E.Tap);
      yield* Deferred.succeed(answer, 5);
      yield* yieldFibers;
      expect(yield* actor.snapshot).toEqual(S.Applied({ balance: 5, taps: 1 }));
    }),
  );

  it.scopedLive("goes to a state after a typed failure", () =>
    Effect.gen(function* () {
      const { actor, answer } = yield* controlled;
      yield* Deferred.fail(answer, CardError.make({ reason: "expired" }));
      yield* yieldFibers;
      expect(yield* actor.snapshot).toEqual(S.Failed({ reason: "expired" }));
    }),
  );

  it.scopedLive("drops a result that comes after its state ended, also after a new entry", () =>
    Effect.gen(function* () {
      const { actor, answer } = yield* controlled;
      yield* Effect.sync(() => {
        actor.client.send(E.Cancel);
        actor.client.send(E.Apply({ code: "b" }));
        Deferred.doneUnsafe(answer, Effect.succeed(5));
      });
      yield* yieldFibers;
      expect(yield* actor.snapshot).toEqual(S.Applying({ code: "b", taps: 0 }));
    }),
  );

  it.effect("holds the laws of every machine", () =>
    assertLaws(makeMachine(), {
      layer: Layer.succeed(
        Cards,
        Cards.of({
          apply: (code) => {
            if (code.length > 3) return Effect.fail(CardError.make({ reason: "long" }));
            return Effect.sleep("1 second").pipe(Effect.as(code.length));
          },
        }),
      ),
    }),
  );

  it.effect("is in the graph, and gives step and explore its result", () =>
    Effect.sync(() => {
      const machine = makeMachine();
      const graph = Machine.graph(machine);
      const applying = graph.states.find((state) => state.tag === "Applying");
      expect(applying?.handles).toEqual(["Tap", "Cancel"]);
      expect(applying?.effects).toEqual([{ method: "invoke", name: "applyCard" }]);
      expect(graph.edges.filter((edge) => edge.outcome !== undefined)).toEqual(
        (["success", "failure"] as const).map((result) => ({
          from: "Applying",
          event: undefined,
          guarded: false,
          reenter: false,
          wildcard: false,
          outcome: { effect: "applyCard", result },
        })),
      );
      expect(
        Machine.audit(Machine.make({ state: S, event: E, initial: S.Idle })).stuckStates,
      ).toContain("Applying");
      expect(Machine.audit(machine).stuckStates).toEqual([]);

      const succeeded = Machine.outcome(machine, applyCard, Result.succeed(7));
      const failed = Machine.outcome(
        machine,
        applyCard,
        Result.fail(CardError.make({ reason: "no" })),
      );
      const applyingState = S.Applying({ code: "a", taps: 2 });
      expect(Machine.stepSync(machine, applyingState, succeeded).state).toEqual(
        S.Applied({ balance: 7, taps: 2 }),
      );
      expect(Machine.stepSync(machine, S.Idle, succeeded).outcome).toBe("unhandled");
      const explored = Machine.exploreSync(machine, {
        events: [E.Apply({ code: "a" }), E.Cancel, succeeded, failed],
      });
      expect(explored.unreachable).toEqual([]);
      expect(() => Machine.outcome(machine, () => Effect.succeed(1), Result.succeed(1))).toThrow(
        "has no .invoke",
      );
    }),
  );

  it.effect("keeps apart two calls of one state, and shares one run between states", () =>
    Effect.sync(() => {
      const first = () => Effect.succeed("first");
      const second = () => Effect.succeed(2);
      const machine = Machine.make({ state: S, event: E, initial: S.Idle })
        .invoke(S.Idle, first, { onSuccess: ({ value }) => S.Failed({ reason: value }) })
        .invoke(S.Idle, second, {
          name: "first",
          onSuccess: ({ value }) => S.Applied({ balance: value, taps: 0 }),
        })
        .invoke([S.Applied, S.Failed], first, { onSuccess: () => S.Idle });
      const one = Machine.outcome(machine, first, Result.succeed("x"));
      const two = Machine.outcome(machine, second, Result.succeed(3));
      expect(Machine.stepSync(machine, S.Idle, one).state._tag).toBe("Failed");
      expect(Machine.stepSync(machine, S.Idle, two).state._tag).toBe("Applied");
      expect(Machine.stepSync(machine, S.Failed({ reason: "" }), one).state._tag).toBe("Idle");
    }),
  );
});

/** Compile-time only: `tsc` checks this function, nothing calls it. */
export const typeLaws = (actor: ActorRef<typeof S.Type, typeof E.Type>) => {
  const machine = Machine.make({ state: S, event: E, initial: S.Idle });
  // @ts-expect-error -- the run can fail, so `onFailure` is required
  machine.invoke(S.Applying, applyCard, { onSuccess: () => S.Idle });
  machine.invoke(S.Applying, applyCard, {
    // @ts-expect-error -- an event is not a target
    onSuccess: () => E.Tap,
    onFailure: () => S.Idle,
  });
  machine.invoke(S.Applying, applyCard, {
    // @ts-expect-error -- `balance` is new in the target, so it must be given
    onSuccess: ({ state }) => S.Applied.with(state),
    onFailure: () => S.Idle,
  });
  // The value and the error need no annotation.
  machine.invoke([S.Applying, S.Idle], () => Effect.succeed({ total: 1 }), {
    onSuccess: ({ value }) => {
      const total: number = value.total;
      return S.Applied({ balance: total, taps: 0 });
    },
  });
  // Each branch of a handler can need its own service, and the machine needs them all.
  const branching = machine.invoke(S.Applying, applyCard, {
    onSuccess: ({ state, value }) => {
      if (value === 0) return S.Idle;
      if (value < 0) return Effect.as(Effect.service(Audit), S.Idle);
      return Effect.as(Effect.service(Cards), S.Applied.with(state, { balance: value }));
    },
    onFailure: ({ error }) => Effect.as(Effect.service(Clerk), S.Failed(error)),
  });
  // @ts-expect-error -- the spawn needs Cards, Audit and Clerk
  const _none: Effect.Effect<unknown> = Machine.spawn(branching);
  const _all: Effect.Effect<unknown, never, Cards | Audit | Clerk> = Machine.spawn(branching);
  machine.invoke(S.Applying, () => Effect.succeed(1), {
    onSuccess: () => S.Idle,
    // @ts-expect-error -- this run cannot fail, so nothing would call the handler
    onFailure: () => S.Idle,
  });
  // An inline run that reads its state, with both handlers.
  machine.invoke(S.Applying, ({ state }) => Effect.fail(CardError.make({ reason: state.code })), {
    onSuccess: () => S.Idle,
    onFailure: ({ error }) => S.Failed({ reason: error.reason }),
  });
  // @ts-expect-error -- a final state runs nothing
  machine.final(S.Applied).invoke(S.Applied, () => Effect.void, { onSuccess: () => S.Idle });
  // @ts-expect-error -- the success type of the run is a number
  Machine.outcome(machine, applyCard, Result.succeed("5"));
  // @ts-expect-error -- outside code has no event that ends the call
  actor.client.send({ _tag: "ApplySucceeded", value: 5 });
};

type PublicEvent = Exclude<typeof E.Type, { readonly _tag: "Tap" }>;
/** An event that only a `.spawn` sends stays private when the actor is published like this. */
export const publicActor = (
  actor: ActorRef<typeof S.Type, typeof E.Type>,
): Pick<ActorRef<typeof S.Type, PublicEvent>, "send" | "can" | "snapshot" | "subscribe"> => actor;
export const privateEvent = (actor: ReturnType<typeof publicActor>) =>
  // @ts-expect-error -- `Tap` is not public
  actor.send(E.Tap);
