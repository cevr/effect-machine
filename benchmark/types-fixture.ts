/**
 * Generates the source of a machine with the shape of the largest machines in the
 * application this library serves: about 40 states that share about 20 fields, about
 * 45 events and about 160 builder calls. The text depends only on `machineIndex`, so
 * two runs check the same program.
 */

const stateCount = 40;
const eventCount = 45;

/** Every state carries these fields. `Domain` types stand for values from an application API. */
const sharedFields: ReadonlyArray<readonly [name: string, schema: string]> = [
  ["lease", "LeaseSchema"],
  ["order", "OrderSchema"],
  ["selectedItem", "Schema.UndefinedOr(ItemSchema)"],
  ["editedItem", "Schema.UndefinedOr(ItemSchema)"],
  ["guest", "Schema.UndefinedOr(GuestSchema)"],
  ["policy", "Schema.UndefinedOr(PolicySchema)"],
  ["failure", "Schema.UndefinedOr(FailureSchema)"],
  ["mode", 'Schema.Literals(["default", "combo", "edit"])'],
  ["promoCode", "Schema.UndefinedOr(Schema.String)"],
  ["pickupTime", "Schema.UndefinedOr(Schema.Finite)"],
  ["revision", "Schema.Finite"],
  ["bagPrompted", "Schema.UndefinedOr(Schema.Boolean)"],
  ["alcoholPrompted", "Schema.UndefinedOr(Schema.Boolean)"],
  ["upsellPrompted", "Schema.UndefinedOr(Schema.Boolean)"],
  ["rewardIds", "Schema.Array(Schema.String)"],
  ["hintIds", "Schema.Array(Schema.String)"],
  ["quantities", "Schema.Record(Schema.String, Schema.Finite)"],
  [
    "unavailable",
    'Schema.UndefinedOr(Schema.Array(Schema.Union([Schema.Struct({ kind: Schema.Literal("item"), itemId: Schema.String }), Schema.Struct({ kind: Schema.Literal("option"), itemId: Schema.String, optionId: Schema.String })])))',
  ],
  ["returnTo", 'Schema.UndefinedOr(Schema.Literals(["menu", "cart"]))'],
  ["screenRevision", "Schema.Finite"],
];

const stateTag = (index: number): string => `Step${index % stateCount}`;
const eventTag = (index: number): string => `Event${index % eventCount}`;

/** Every third state has required fields of its own, which a transition into it must give. */
const hasOwnFields = (index: number): boolean => (index % stateCount) % 3 === 0;
/** Event payloads cycle through none, an item and a failure. */
const eventPayload = (index: number): "none" | "item" | "failure" =>
  (["none", "item", "failure"] as const)[(index % eventCount) % 3]!;

const targetExpression = (index: number, source: string): string =>
  hasOwnFields(index)
    ? `State.${stateTag(index)}.with(${source}, { item: ${source}.order.items[0]!, attempt: ${source}.revision })`
    : `State.${stateTag(index)}.with(${source})`;

const updateExpression = (target: number, event: number): string => {
  const own = hasOwnFields(target) ? "attempt: 0, item: state.order.items[0]!, " : "";
  const updateByPayload = {
    none: "revision: state.revision + 1",
    item: "selectedItem: event.item, revision: state.revision + 1",
    failure: "failure: event.failure",
  };
  return `State.${stateTag(target)}.with(state, { ${own}${updateByPayload[eventPayload(event)]} })`;
};

const range = (length: number): ReadonlyArray<number> =>
  Array.from({ length }, (_, index) => index);

export const domainSource = `import { Context, Effect, Predicate, Schema } from "effect";

export interface Price { readonly amount: number; readonly currency: "aud" | "usd"; readonly tax?: number }
export interface Option { readonly id: string; readonly name: string; readonly price: Price; readonly children?: ReadonlyArray<Option> }
export interface Item { readonly id: string; readonly name: string; readonly price: Price; readonly options: ReadonlyArray<Option>; readonly quantity: number; readonly note?: string }
export interface Guest { readonly name: string; readonly phone?: string; readonly points: ReadonlyMap<string, number> }
export interface Order { readonly id: string; readonly items: ReadonlyArray<Item>; readonly guest?: Guest; readonly totals: { readonly subtotal: Price; readonly total: Price } }
export interface Lease { readonly id: string; readonly signal: AbortSignal; readonly isCurrent: () => boolean }
export interface Policy { readonly canEdit: boolean; readonly limits: Readonly<Record<string, number>> }

export class TaskFailure extends Schema.TaggedError<TaskFailure>()("TaskFailure", { message: Schema.String }) {}

const declared = <A>(): Schema.Schema<A> => Schema.declare((input): input is A => Predicate.isObject(input));
export const ItemSchema = declared<Item>();
export const GuestSchema = declared<Guest>();
export const OrderSchema = declared<Order>();
export const LeaseSchema = declared<Lease>();
export const PolicySchema = declared<Policy>();
export const FailureSchema = declared<TaskFailure>();

export class Reads extends Context.Service<Reads, {
  readonly order: (lease: Lease) => Effect.Effect<Order, TaskFailure>;
  readonly policy: (lease: Lease) => Effect.Effect<Policy, TaskFailure>;
  readonly canEdit: Effect.Effect<boolean>;
}>()("benchmark/Reads") {}
export class Operations extends Context.Service<Operations, {
  readonly submit: (order: Order) => Effect.Effect<Item, TaskFailure>;
  readonly transition: Effect.Effect<void>;
}>()("benchmark/Operations") {}
`;

/** The same imports as a machine and no machine: the cost that no change here can move. */
export const controlSource = `import { Effect, Schema } from "effect";
import { Event, Machine, State } from "effect-machine";
import * as Domain from "./domain.js";
export const control = [Effect, Schema, Event, Machine, State, Domain];
`;

export const machineSource = (machineIndex: number): string => {
  // The offset gives each machine other transitions, so no machine reuses another's checks.
  const offset = machineIndex * 7;
  const lines: Array<string> = [
    'import { Duration, Effect } from "effect";',
    'import { Event as makeEvent, Machine, State as makeState } from "effect-machine";',
    'import { Schema } from "effect";',
    'import { FailureSchema, GuestSchema, ItemSchema, LeaseSchema, Operations, OrderSchema, PolicySchema, Reads, type Lease, type Order } from "./domain.js";',
    "",
    "const sharedFields = {",
    ...sharedFields.map(([name, schema]) => `  ${name}: ${schema},`),
    `  machine${machineIndex}: Schema.UndefinedOr(Schema.String),`,
    "};",
    "",
    "export const State = makeState({",
    ...range(stateCount).map((index) =>
      hasOwnFields(index)
        ? `  ${stateTag(index)}: { ...sharedFields, item: ItemSchema, attempt: Schema.Finite },`
        : `  ${stateTag(index)}: { ...sharedFields },`,
    ),
    "  Finished: { order: OrderSchema },",
    "});",
    "export type State = typeof State.Type;",
    "",
    "export const Event = makeEvent({",
    ...range(eventCount).map((index) => {
      const fieldsByPayload = {
        none: "{}",
        item: "{ item: ItemSchema }",
        failure: "{ failure: FailureSchema }",
      };
      return `  ${eventTag(index)}: ${fieldsByPayload[eventPayload(index)]},`;
    }),
    "});",
    "export type Event = typeof Event.Type;",
    "type Step = Exclude<State, { readonly _tag: 'Finished' }>;",
    "",
    "const isEditable = ({ state }: { readonly state: Step }): boolean => state.mode !== 'edit';",
    "const canEdit = (_input: { readonly state: Step }): Effect.Effect<boolean, never, Reads> =>",
    "  Effect.flatMap(Reads, (reads) => reads.canEdit);",
    `const leave = (state: Step): Effect.Effect<State, never, Operations> =>`,
    `  Effect.flatMap(Operations, (operations) => operations.transition).pipe(Effect.as(${targetExpression(offset + 1, "state")}));`,
    "const loadOrder = ({ state }: { readonly state: Step }) => Effect.flatMap(Reads, (reads) => reads.order(state.lease));",
    "const submit = ({ state }: { readonly state: Step }) => Effect.flatMap(Operations, (operations) => operations.submit(state.order));",
    "",
    "export const machine = Machine.make({",
    "  state: State,",
    "  event: Event,",
    "  initial: ({ lease, order }: { readonly lease: Lease; readonly order: Order }) => State.Step1({",
    "    lease, order, selectedItem: undefined, editedItem: undefined, guest: undefined, policy: undefined,",
    "    failure: undefined, mode: 'default', promoCode: undefined, pickupTime: undefined, revision: 0,",
    "    bagPrompted: undefined, alcoholPrompted: undefined, upsellPrompted: undefined, rewardIds: [],",
    "    hintIds: [], quantities: {}, unavailable: undefined, returnTo: undefined, screenRevision: 0,",
    `    machine${machineIndex}: undefined,`,
    "  }),",
    "})",
  ];

  // 92 transitions, 40 conditional ones: the measured mix of the three largest machines.
  for (const index of range(92)) {
    const source = stateTag(index);
    const event = offset + index * 2;
    const target = index * 3 + offset + 1;
    if (index % 6 === 0) {
      lines.push(`  .on(State.${source}, Event.${eventTag(event)}, ({ state }) => leave(state))`);
    } else if (index % 3 === 0) {
      lines.push(
        `  .on(State.${source}, Event.${eventTag(event)}, ({ state }) => ${targetExpression(target, "state")})`,
      );
    } else {
      const parameter = eventPayload(event) === "none" ? "{ state }" : "{ state, event }";
      lines.push(
        `  .on(State.${source}, Event.${eventTag(event)}, (${parameter}) => ${updateExpression(target, event)})`,
      );
    }
  }
  for (const index of range(40)) {
    const event = offset + index * 2 + 1;
    const parameter = eventPayload(event) === "none" ? "{ state }" : "{ state, event }";
    const guard = index % 2 === 0 ? "isEditable" : "canEdit";
    lines.push(
      `  .when(State.${stateTag(index)}, Event.${eventTag(event)}, ${guard}, (${parameter}) => ${updateExpression(index + 5, event)})`,
    );
  }
  for (const index of range(12)) {
    const work =
      index % 2 === 0
        ? { run: "loadOrder", success: "Event.Event0" }
        : { run: "submit", success: "Event.Event1({ item })" };
    const parameter = index % 2 === 0 ? "(_order: Order)" : "(item)";
    lines.push(
      `  .task(State.${stateTag(index * 3 + 2)}, ${work.run}, { onSuccess: ${parameter} => ${work.success}, onFailure: (failure) => Event.Event2({ failure }) })`,
    );
  }
  for (const index of range(5)) {
    lines.push(
      `  .spawn(State.${stateTag(index * 7)}, ({ self, state }) => Effect.flatMap(Reads, (reads) => reads.policy(state.lease)).pipe(Effect.andThen(self.send(Event.Event0)), Effect.catchTag("TaskFailure", (failure) => self.send(Event.Event2({ failure })))))`,
    );
  }
  for (const index of range(4)) {
    lines.push(
      `  .reenter(State.${stateTag(index * 5 + 1)}, Event.Event${index * 3 + 3}, ({ state }) => ${targetExpression(index * 5 + 1, "state")})`,
    );
  }
  for (const index of range(3)) {
    lines.push(
      `  .timeout(State.${stateTag(index * 11 + 4)}, { duration: Duration.seconds(30), event: Event.Event0 })`,
      `  .immediateWhen(State.${stateTag(index * 9 + 7)}, ({ state }) => state.revision > 100, ({ state }) => ${targetExpression(index + 2, "state")})`,
    );
  }
  lines.push(
    "  .on([State.Step4, State.Step5, State.Step7], Event.Event44, ({ state }) => State.Finished.with(state))",
    "  .background(() => Effect.flatMap(Operations, (operations) => operations.transition))",
    "  .final(State.Finished, ({ state }) => state.order);",
    "",
    "export const program = Effect.fn('program')(function* (input: { readonly lease: Lease; readonly order: Order }) {",
    "  const actor = yield* Machine.spawn(machine, { input });",
    "  yield* actor.start;",
    "  yield* actor.send(Event.Event0);",
    "  const state = yield* actor.snapshot;",
    "  return State.$match(state, {",
    ...range(stateCount).map((index) => `    ${stateTag(index)}: (value) => value.revision,`),
    "    Finished: (value) => value.order.items.length,",
    "  });",
    "});",
    "",
  );
  return lines.join("\n");
};
