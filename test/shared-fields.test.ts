import { describe, expect, it } from "effect-bun-test";
import { Effect, Schema } from "effect";

import { Event, Machine, State } from "../src/index.js";

const shared = {
  orderId: Schema.String,
  tip: Schema.Finite,
  receipt: Schema.optionalKey(Schema.String),
  paid: Schema.NullOr(Schema.Finite),
};
const S = State(
  {
    Editing: {},
    Paying: { amount: Schema.Finite },
    Done: { paid: Schema.Finite },
  },
  { shared },
);
// The same states, written out.
const Spread = State({
  Editing: { ...shared },
  Paying: { ...shared, amount: Schema.Finite },
  Done: { ...shared, paid: Schema.Finite },
});
const E = Event({ Pay: { amount: Schema.Finite }, Tip: { tip: Schema.Finite }, Paid: {} });

const machine = Machine.make({
  state: S,
  event: E,
  initial: S.Editing({ orderId: "o1", tip: 0, paid: null }),
})
  .on(S.Editing, E.Pay, ({ state, event }) => S.Paying.with(state, { amount: event.amount }))
  .on([S.Editing, S.Paying], E.Tip, ({ state, event }) => S.with(state, { tip: event.tip }))
  .on(S.Paying, E.Paid, ({ state }) => S.Done.with(state, { paid: state.amount + state.tip }))
  .final(S.Done);

describe("shared fields", () => {
  it.scopedLive("go with the machine from state to state", () =>
    Effect.gen(function* () {
      const actor = yield* Machine.spawn(machine);
      yield* actor.start;
      yield* actor.call(E.Pay({ amount: 5 }));
      yield* actor.call(E.Tip({ tip: 2 }));
      expect(yield* actor.snapshot).toEqual(
        S.Paying({ orderId: "o1", tip: 2, paid: null, amount: 5 }),
      );
      yield* actor.call(E.Paid);
      expect(yield* actor.snapshot).toEqual(S.Done({ orderId: "o1", tip: 2, paid: 7 }));
    }),
  );

  it.effect("give the same schema as fields written in each state", () =>
    Effect.sync(() => {
      const values: ReadonlyArray<unknown> = [
        { _tag: "Editing", orderId: "o1", tip: 0, paid: null },
        { _tag: "Editing", orderId: "o1", tip: 0, paid: null, receipt: "r" },
        { _tag: "Paying", orderId: "o1", tip: 0, paid: null, amount: 1 },
        { _tag: "Paying", tip: 0, paid: null, amount: 1 },
        { _tag: "Editing", tip: 0, paid: null },
        { _tag: "Done", orderId: "o1", tip: 0, paid: null },
        { _tag: "Done", orderId: "o1", tip: 0, paid: 3 },
      ];
      const accepted = values.map(Schema.is(S));
      expect(accepted).toEqual([true, true, true, false, false, false, true]);
      expect(values.map(Schema.is(Spread))).toEqual(accepted);
    }),
  );
});

export const typeLaws = ({
  state,
  editing,
}: {
  readonly state: typeof S.Type;
  readonly editing: ReturnType<typeof S.Editing>;
}) => {
  const orderId: string = state.orderId;
  const paid: number | null = state.paid;
  // The target needs only its own fields.
  S.Paying.with(editing, { amount: 5 });
  // A state that declares a shared field again has its own type for it.
  S.Done.with(editing, { paid: 5 });
  // An update of any state keeps the type of the source.
  const still: ReturnType<typeof S.Editing> = S.with(editing, { tip: 1 });
  // @ts-expect-error -- `amount` belongs to Paying only
  S.Paying.with(editing);
  // @ts-expect-error -- `paid` can be null in Editing, and Done needs a number
  S.Done.with(editing);
  // @ts-expect-error -- a constructor needs the shared fields too
  S.Paying({ amount: 5 });
  // @ts-expect-error -- `amount` is not in every state
  S.with(state, { amount: 5 });
  // @ts-expect-error -- not a field of any state
  void state.missing;
  return { orderId, paid, still };
};
