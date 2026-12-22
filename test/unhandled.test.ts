// @effect-diagnostics strictEffectProvide:off - tests are entry points
import { Cause, Effect, Logger, References, Schema } from "effect";
import { describe, expect, it, yieldFibers } from "effect-bun-test";

import {
  type AnyInspectionEvent,
  collectingInspector,
  Event,
  Machine,
  State,
  UnhandledEventError,
} from "../src/index.js";

const S = State({
  Idle: {},
  Loading: { attempt: Schema.Finite },
  Ready: {},
  // Seeded defect: no handler, no eventless transition, not final.
  Trap: {},
  Done: {},
});
const E = Event({
  Load: {},
  Loaded: {},
  Break: {},
  Finish: {},
  // Seeded defects: Ghost has no rule at all; Shadow is only postponed.
  Ghost: {},
  Shadow: {},
});

const make = (onUnhandled?: Machine.UnhandledPolicy) =>
  Machine.make({ state: S, event: E, initial: S.Idle, onUnhandled })
    .final(S.Done)
    .when(
      S.Idle,
      E.Load,
      ({ event }) => event._tag === "Load",
      () => S.Loading({ attempt: 1 }),
    )
    .on(S.Loading, E.Loaded, () => S.Ready)
    .postpone(S.Loading, E.Finish)
    .postpone(S.Loading, E.Shadow)
    .when(
      S.Ready,
      E.Load,
      () => false,
      () => S.Loading({ attempt: 2 }),
    )
    .on(S.Ready, E.Break, () => S.Trap)
    .on(S.Ready, E.Finish, () => S.Done);

describe("Machine.audit", () => {
  it.effect("reports exactly the dead events and the states with no way out", () =>
    Effect.sync(() => {
      expect(Machine.audit(make())).toEqual({
        unhandledEvents: ["Ghost", "Shadow"],
        stuckStates: ["Trap"],
      });
    }),
  );

  it.effect("accepts a machine when each defect has a rule, a wildcard rule included", () =>
    Effect.sync(() => {
      const fixed = make()
        .onAny(E.Ghost, () => S.Idle)
        .immediate(S.Trap, () => S.Idle)
        .on(S.Ready, E.Shadow, () => S.Idle);
      expect(Machine.audit(fixed)).toEqual({ unhandledEvents: [], stuckStates: [] });
    }),
  );
});

/** Send the events to a live actor, and give the inspection events of the unhandled ones. */
const run = (
  machine: ReturnType<typeof make>,
  events: ReadonlyArray<typeof E.Type>,
): Effect.Effect<{ seen: ReadonlyArray<unknown>; state: string; types: ReadonlyArray<string> }> =>
  Effect.gen(function* () {
    const inspected: AnyInspectionEvent[] = [];
    const actor = yield* Machine.spawn(machine, { inspect: collectingInspector(inspected) });
    yield* actor.start;
    for (const event of events) yield* actor.send(event);
    yield* yieldFibers;
    const state = (yield* actor.snapshot)._tag;
    yield* actor.stop.pipe(Effect.ignoreCause);
    return {
      state,
      types: inspected.map((event) => event.type),
      seen: inspected
        .filter((event) => event.type === "@machine.unhandled")
        .map((event) => [event.state._tag, event.event._tag, event.reason]),
    };
  });

describe("an event that no handler takes", () => {
  it.effect("gives an inspection event with the reason, and changes nothing else", () =>
    Effect.gen(function* () {
      const { seen, state } = yield* run(make(), [E.Ghost, E.Load, E.Loaded, E.Load, E.Loaded]);
      expect(seen).toEqual([
        ["Idle", "Ghost", "no-handler"],
        // A handler exists, and its guard refused.
        ["Ready", "Load", "rejected"],
        ["Ready", "Loaded", "no-handler"],
      ]);
      expect(state).toBe("Ready");
    }),
  );

  it.effect("does not report a postponed event until a state refuses it", () =>
    Effect.gen(function* () {
      expect((yield* run(make(), [E.Load, E.Shadow, E.Finish])).seen).toEqual([]);
      const { seen } = yield* run(make(), [E.Load, E.Shadow, E.Loaded]);
      expect(seen).toEqual([["Ready", "Shadow", "no-handler"]]);
    }),
  );

  it.effect("does not report the start of an actor", () =>
    Effect.gen(function* () {
      expect((yield* run(make("fail"), [])).seen).toEqual([]);
    }),
  );

  it.effect("logs a warning under the policy `warn`, and only there", () =>
    Effect.gen(function* () {
      const logs: Array<{ level: string; message: unknown; annotations: unknown }> = [];
      const logger = Logger.make((entry) => {
        logs.push({
          level: entry.logLevel,
          message: entry.message,
          annotations: entry.fiber.getRef(References.CurrentLogAnnotations),
        });
      });
      const events = [E.Ghost, E.Load, E.Loaded, E.Load];
      const layer = Logger.layer([logger]);
      const { state } = yield* run(make("warn"), events).pipe(Effect.provide(layer));
      expect(state).toBe("Ready");
      expect(logs).toEqual([
        {
          level: "Warn",
          message: ["The state has no handler for the event"],
          annotations: { state: "Idle", event: "Ghost" },
        },
      ]);
      yield* run(make(), events).pipe(Effect.provide(layer));
      expect(logs).toHaveLength(1);
    }),
  );

  it.effect("stops the actor with a defect under the policy `fail`", () =>
    Effect.gen(function* () {
      const inspected: AnyInspectionEvent[] = [];
      const actor = yield* Machine.spawn(make("fail"), {
        inspect: collectingInspector(inspected),
      });
      yield* actor.start;
      // A guard that refuses is a decision of the machine, not a missing handler.
      for (const event of [E.Load, E.Loaded, E.Load]) yield* actor.send(event);
      yield* yieldFibers;
      expect((yield* actor.snapshot)._tag).toBe("Ready");
      yield* actor.send(E.Ghost);
      const exit = yield* actor.awaitExit;
      if (exit._tag !== "Defect") return expect.unreachable(exit._tag);
      expect(exit.phase).toBe("transition");
      expect(Cause.squash(exit.cause)).toEqual(
        UnhandledEventError.make({ state: "Ready", event: "Ghost" }),
      );
      expect(inspected.map(({ type }) => type).slice(-3)).toContain("@machine.error");
    }),
  );
});
