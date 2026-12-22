import { Effect, Schema } from "effect";
import { expect, test } from "bun:test";

import { Event, Machine, State } from "../src/index.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Payload<Value> = {
  [Key in keyof Value as Key extends "~effect/Brand" | symbol ? never : Key]: Value[Key];
};
type Variant<Union, Tag> = Payload<Extract<Union, { readonly _tag: Tag }>>;
type StructType<Tag extends string, Fields extends Schema.Struct.Fields> = Payload<
  Schema.Schema.Type<Schema.TaggedStruct<Tag, Fields>>
>;

const plain = { id: Schema.String, note: Schema.UndefinedOr(Schema.String), 1: Schema.Boolean };
const modified = {
  id: Schema.String,
  optionalKey: Schema.optionalKey(Schema.String),
  optional: Schema.optional(Schema.String),
  mutable: Schema.mutableKey(Schema.String),
};

const S = State({ Plain: plain, Modified: modified, Empty: {} });
const E = Event({
  Tell: { id: Schema.String },
  Ask: Event.reply({ id: Schema.String }, Schema.Boolean),
});
const OtherState = State({ Plain: { other: Schema.String }, Empty: {} });
const OtherEvent = Event({ Tell: { other: Schema.String } });

// A variant's value has the type that effect gives the same struct.
const equal: [
  Equal<Variant<typeof S.Type, "Plain">, StructType<"Plain", typeof plain>>,
  Equal<Variant<typeof S.Type, "Modified">, StructType<"Modified", typeof modified>>,
  Equal<Parameters<typeof S.Plain>[0], Schema.Struct.Type<typeof plain>>,
  Equal<Parameters<typeof S.Modified>[0], Schema.Struct.Type<typeof modified>>,
  Equal<Parameters<typeof E.Ask>[0], { readonly id: string }>,
] = [true, true, true, true, true];

const machine = Machine.make({ state: S, event: E, initial: S.Empty });

/** Never called: the compiler is the check. */
export const builderBounds = () => {
  // @ts-expect-error - a state of another schema
  machine.on(OtherState.Plain, E.Tell, () => S.Empty);
  // @ts-expect-error - an event of another schema
  machine.on(S.Empty, OtherEvent.Tell, () => S.Empty);
  // @ts-expect-error - a list with a state of another schema
  machine.on([S.Empty, OtherState.Plain], E.Tell, () => S.Empty);
  // @ts-expect-error - the handler returns a state of another schema
  machine.on(S.Empty, E.Tell, () => OtherState.Empty);
  // @ts-expect-error - a spread keeps the brand, but `id` has the wrong type
  machine.on(S.Plain, E.Tell, ({ state }) => ({ ...state, id: 1 }));
  // @ts-expect-error - the same inside an Effect
  machine.on(S.Plain, E.Tell, ({ state }) => Effect.succeed({ ...state, id: 1 }));
  // @ts-expect-error - an event with a reply needs `Machine.reply`
  machine.on(S.Empty, E.Ask, () => S.Empty);
  // @ts-expect-error - the reply has the wrong type
  machine.on(S.Empty, E.Ask, () => Machine.reply(S.Empty, "yes"));
  // @ts-expect-error - a task must end in an event of this machine
  machine.task(S.Empty, () => Effect.void, { onSuccess: () => OtherEvent.Tell({ other: "" }) });
  machine
    .on([S.Plain, S.Modified], E.Tell, ({ state, event }) =>
      S.Plain.with(state, { id: event.id, note: undefined, 1: true }),
    )
    .on(S.Plain, E.Tell, ({ state }) => ({ ...state, id: "2" }))
    .on(S.Empty, E.Ask, () => Machine.reply(S.Empty, true))
    .task(S.Empty, () => Effect.void, { onSuccess: () => E.Tell({ id: "" }) });
};

test("the value of a variant has the type of the same effect struct", () => {
  expect(equal).toEqual([true, true, true, true, true]);
});
