import { describe, expect, it, test } from "effect-bun-test";
import { Effect, Schema } from "effect";

import { Event, Machine, State } from "../src/index.js";
import { assertLaws } from "../src/testing/index.js";

class Lease extends Schema.Class<Lease>("Lease")({ id: Schema.String }) {}
const isSignal = (value: unknown): value is AbortSignal => value instanceof AbortSignal;
const Signal = Schema.declare(isSignal);

const definition = {
  Idle: {},
  Loading: {
    url: Schema.String,
    since: Schema.DateFromString,
    // @effect-diagnostics-next-line schemaNumber:off -- the test of NaN and Infinity
    ratio: Schema.Number,
    lease: Lease,
    note: Schema.optionalKey(Schema.NullOr(Schema.String)),
    extra: Schema.Json,
    counts: Schema.Record(Schema.String, Schema.Finite),
  },
  Done: { result: Schema.Union([Schema.String, Schema.Array(Schema.Finite)]) },
};
const S = State.serializable(definition);
const E = Event({ Load: { url: Schema.String }, Loaded: {} });

const loading = (ratio: number) =>
  S.Loading({
    url: "/a",
    since: Schema.decodeSync(Schema.DateFromString)("2026-01-02T03:04:05.006Z"),
    ratio,
    lease: Lease.make({ id: "l" }),
    extra: { a: [1, null, "b"] },
    counts: { a: 1 },
  });

const Text = Schema.fromJsonString(S);
const throughText = (state: typeof S.Type) =>
  Schema.decodeSync(Text)(Schema.encodeSync(Text)(state));

describe("State.serializable", () => {
  test("gives back the state that it wrote as text", () => {
    const states = [
      loading(0.5),
      loading(Number.NaN),
      loading(Number.POSITIVE_INFINITY),
      S.Loading.with(loading(1), { note: null }),
      S.Done({ result: "x" }),
      S.Done({ result: [1, 2] }),
    ];
    for (const state of states) {
      expect(throughText(state)).toEqual(state);
    }
    expect(throughText(S.Idle)).toMatchObject({ _tag: "Idle" });
  });

  test("reads and writes the text that State wrote before (version 0.32)", () => {
    const stored =
      '{"_tag":"Loading","url":"/a","since":"2026-01-02T03:04:05.006Z","ratio":0.5,"lease":{"id":"l"},"extra":{"a":[1,null,"b"]},"counts":{"a":1}}';
    expect(Schema.decodeSync(Text)(stored)).toEqual(loading(0.5));
    expect(Schema.encodeSync(Text)(loading(0.5))).toBe(stored);
  });

  it.effect("has a law: each state that the machine enters goes through JSON", () =>
    Effect.gen(function* () {
      const Positive = Schema.Finite.check(Schema.isGreaterThan(0));
      const Balance = State.serializable({ Open: { cents: Positive } });
      const Pay = Event({ Pay: { cents: Schema.Finite } });
      const wallet = (spend: (cents: number, by: number) => number) =>
        Machine.make({ state: Balance, event: Pay, initial: Balance.Open({ cents: 5 }) }).on(
          Balance.Open,
          Pay.Pay,
          ({ state, event }) => Balance.Open({ cents: spend(state.cents, event.cents) }),
        );
      const events = [Pay.Pay({ cents: 3 })];
      const error = yield* Effect.flip(
        assertLaws(
          wallet((cents, by) => cents - by),
          { events },
        ),
      );
      expect(error.message).toContain("persist");
      yield* assertLaws(
        wallet((cents, by) => Math.max(1, cents - by)),
        { events },
      );
    }),
  );

  it.scopedLive("goes on from the state that it read", () =>
    Effect.gen(function* () {
      const machine = Machine.make({ state: S, event: E, initial: S.Idle })
        .on(S.Loading, E.Loaded, ({ state }) => S.Done({ result: state.url }))
        .final(S.Done);
      const actor = yield* Machine.spawn(machine, { hydrate: throughText(loading(1)) });
      yield* actor.start;
      yield* actor.call(E.Loaded);
      expect(yield* actor.awaitFinal).toEqual(S.Done({ result: "/a" }));
    }),
  );

  test("throws at the definition for what the types cannot show", () => {
    // A type annotation hides what the schema does.
    const hidden: Schema.Codec<string, string> = Schema.Any;
    expect(() => State.serializable({ A: { hidden } })).toThrow(
      "State.serializable: A.hidden encodes to Any, which JSON cannot carry",
    );
    const nested = Schema.Struct({ list: Schema.Array(hidden) });
    expect(() => State.serializable({ A: {}, B: { nested } })).toThrow("B.nested.list[] encodes");
    expect(() => State.serializable({ A: {} }, { shared: { hidden } })).toThrow("A.hidden encodes");
  });
});

export const typeLaws = () => {
  // @ts-expect-error -- a class instance of the host does not encode to JSON
  State.serializable({ A: { signal: Signal } });
  // @ts-expect-error -- Schema.Date encodes to a Date; use DateFromString
  State.serializable({ A: { at: Schema.Date } });
  // @ts-expect-error -- JSON has no undefined; use optionalKey or NullOr
  State.serializable({ A: { name: Schema.UndefinedOr(Schema.String) } });
  // @ts-expect-error -- unknown can be anything
  State.serializable({ A: { data: Schema.Unknown } });
  // @ts-expect-error -- a nested field is checked too
  State.serializable({ A: { nested: Schema.Struct({ signal: Signal }) } });
  // @ts-expect-error -- any hides everything
  State.serializable({ A: { data: Schema.Any } });
  // @ts-expect-error -- a shared field is checked too
  State.serializable({ A: {} }, { shared: { signal: Signal } });
  const encoded: (state: typeof S.Type) => Schema.Json = Schema.encodeSync(S);
  // @ts-expect-error -- the encoded form of a plain State is unknown
  const unknownEncoded: (state: unknown) => Schema.Json = Schema.encodeUnknownSync(
    State(definition),
  );
  return { encoded, unknownEncoded };
};
