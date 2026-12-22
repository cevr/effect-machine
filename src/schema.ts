/**
 * Schema-first State/Event definitions for effect-machine.
 *
 * `State` and `Event` provide one source of truth that combines:
 * - Schema for validation/serialization
 * - Variant constructors (like Data.taggedEnum)
 * - $is and $match helpers for pattern matching
 * - Brand integration for compile-time safety
 *
 * @example
 * ```ts
 * import { State, Event, Machine } from "effect-machine"
 *
 * // Define schema-first state
 * const OrderState = State({
 *   Pending: { orderId: Schema.String },
 *   Shipped: { trackingId: Schema.String },
 * })
 * const OrderEvent = Event({
 *   Ship: { trackingId: Schema.String },
 * })
 *
 * // Infer type from schema
 * type OrderState = typeof OrderState.Type
 *
 * // Use constructors
 * const pending = OrderState.Pending({ orderId: "123" })
 *
 * // Pattern match
 * OrderState.$match(state, {
 *   Pending: (s) => `Order ${s.orderId} pending`,
 *   Shipped: (s) => `Shipped: ${s.trackingId}`,
 * })
 *
 * // Use the schemas to define a machine
 * const machine = Machine.make({
 *   state: OrderState,
 *   event: OrderEvent,
 *   initial: pending,
 * })
 * ```
 *
 * @module
 */
import { Schema } from "effect";
import { findNotJson } from "./internal/json.js";
import type { FullStateBrand, FullEventBrand, ReplyTypeBrand } from "./internal/brands.js";
import { InvalidSchemaError, MissingMatchHandlerError } from "./errors.js";

// ============================================================================
// Reply Schema Symbol
// ============================================================================

const ReplySchemaSymbol: unique symbol = Symbol.for("effect-machine/ReplySchema");
export type ReplySchemaSymbol = typeof ReplySchemaSymbol;

/**
 * Fields annotated with a reply schema.
 * Structurally identical to Schema.Struct.Fields at runtime,
 * but carries the reply schema type at compile time.
 */
export type ReplyFields<F extends Schema.Struct.Fields, RS extends Schema.Schema<unknown>> = F & {
  readonly [ReplySchemaSymbol]: RS;
};

/**
 * Payload fields that actually flow through constructors and runtime values.
 * Reply schema metadata is type-only and must not leak into payload shapes.
 */
type PayloadFields<F extends Schema.Struct.Fields> = {
  readonly [K in keyof F as K extends ReplySchemaSymbol ? never : K]: F[K];
};

// ============================================================================
// Type Helpers
// ============================================================================

/**
 * Extract the TypeScript type from a TaggedStruct schema
 */

/** The tag as a field, so that one mapped type can build the whole value. */
interface TagField<Tag extends string> {
  readonly _tag: { readonly Type: Tag };
}

/** The fields that a plain mapped type cannot build: optional keys, mutable keys, reply metadata. */
type SpecialKeys<Fields> = {
  [K in keyof Fields]: K extends ReplySchemaSymbol
    ? K
    : Fields[K] extends
          | { readonly "~type.optionality": "optional" }
          | { readonly "~type.mutability": "mutable" }
      ? K
      : never;
}[keyof Fields];

type TaggedStructType<Tag extends string, Fields extends Schema.Struct.Fields> = [
  SpecialKeys<Fields>,
] extends [never]
  ? {
      readonly [K in keyof (Fields & TagField<Tag>)]: (Fields & TagField<Tag>)[K]["Type"];
    } & {}
  : Schema.Schema.Type<Schema.TaggedStruct<Tag, PayloadFields<Fields>>>;
type ConstructorArgs<Fields extends Schema.Struct.Fields> = [SpecialKeys<Fields>] extends [never]
  ? { readonly [K in keyof Fields]: Fields[K]["Type"] } & {}
  : Schema.Struct.Type<PayloadFields<Fields>>;

/**
 * Build variant schemas type from definition
 */
type VariantSchemas<D extends Record<string, Schema.Struct.Fields>> = {
  readonly [K in keyof D & string]: Schema.TaggedStruct<K, PayloadFields<D[K]>>;
};

/**
 * Build union type from variant schemas.
 * Reply-bearing variants carry ReplyTypeBrand<R> for ask() inference.
 */
export type VariantsUnion<D extends Record<string, Schema.Struct.Fields>> = {
  [K in keyof D & string]: TaggedStructType<K, D[K]> &
    (D[K] extends { readonly [ReplySchemaSymbol]: Schema.Schema<infer R> }
      ? ReplyTypeBrand<R>
      : unknown);
}[keyof D & string];

/**
 * Check if fields are empty (no required string properties).
 * Symbol keys (like ReplySchemaSymbol) are metadata, not payload fields.
 */
type IsEmptyFields<Fields extends Schema.Struct.Fields> = string & keyof Fields extends never
  ? true
  : false;

/**
 * Resolve the reply brand for a variant's fields.
 * If fields carry ReplySchemaSymbol, adds ReplyTypeBrand<R>.
 */
type VariantReplyBrand<Fields extends Schema.Struct.Fields> = Fields extends {
  readonly [ReplySchemaSymbol]: Schema.Schema<infer R>;
}
  ? ReplyTypeBrand<R>
  : unknown;

/** The fields of a variant's value: everything but its tag. */
type FieldNames<Variant> = Exclude<keyof Variant, "_tag">;

/**
 * Builds a variant from another value of the same schema: copies the fields that both
 * have, then writes `fields` over them.
 *
 * `Name` is inferred from the keys of `fields` only (a source that is itself an `Omit`
 * would give keys too), and the source must have every field that `fields` does not give. So each field of the result has one checked origin.
 * `Pick` and not `Partial`: `Partial` also accepts `undefined` for a required field.
 *
 * The first overload is the second one without `fields`. It has no type parameter, which
 * makes the most frequent call cheaper to check.
 */
interface VariantWith<Variant, Brand> {
  (source: Omit<Variant, "_tag"> & Brand): Variant & Brand;
  <Name extends FieldNames<Variant>>(
    source: Omit<Variant, NoInfer<Name> | "_tag"> & Brand,
    fields: Pick<Variant, Name>,
  ): Variant & Brand;
}

/**
 * Constructor functions for each variant.
 * Empty structs: plain values with `_tag`: `State.Idle`
 * Non-empty structs require args: `State.Loading({ url })`
 *
 * Each variant also has a `with` method for constructing from another value of the
 * same schema; see {@link VariantWith}.
 * Reply-bearing variants carry ReplyTypeBrand<R> for ask() type inference.
 */
type VariantConstructors<D extends Record<string, Schema.Struct.Fields>, Brand> = {
  readonly [K in keyof D & string]: IsEmptyFields<D[K]> extends true
    ? TaggedStructType<K, D[K]> &
        Brand &
        VariantReplyBrand<D[K]> & {
          readonly with: (source: Brand) => TaggedStructType<K, D[K]> & Brand;
        }
    : ((
        args: ConstructorArgs<D[K]>,
      ) => TaggedStructType<K, D[K]> & Brand & VariantReplyBrand<D[K]>) & {
        readonly with: VariantWith<TaggedStructType<K, D[K]>, Brand>;
        readonly _tag: K;
      };
};

/**
 * Keys present in ALL variants (intersection of field names).
 * Used by union-level `with` to accept only fields safe to update
 * regardless of which variant the source is.
 */
type SharedKeys<D extends Record<string, Schema.Struct.Fields>> = keyof D[keyof D & string] &
  string;

/**
 * The shared fields, each with the type that every variant accepts. A key that has
 * types with nothing in common (`string` here, `number` there) becomes `never`.
 */
type SharedFields<D extends Record<string, Schema.Struct.Fields>> = {
  readonly [Key in SharedKeys<D>]: {
    readonly [K in keyof D & string]: (
      value: TaggedStructType<K, D[K]>[Key & keyof TaggedStructType<K, D[K]>],
    ) => void;
  }[keyof D & string] extends (value: infer Value) => void
    ? Value
    : never;
};

/** Each state with the shared fields; its own schema of a field wins. */
export type WithShared<
  D extends Record<string, Schema.Struct.Fields>,
  Shared extends Schema.Struct.Fields,
> = {
  readonly [K in keyof D]: keyof D[K] extends never ? Shared : Omit<Shared, keyof D[K]> & D[K];
};

/**
 * Pattern matching cases type
 */
type MatchCases<D extends Record<string, Schema.Struct.Fields>, Brand, R> = {
  readonly [K in keyof D & string]: (value: TaggedStructType<K, D[K]> & Brand) => R;
};

/**
 * Base schema interface with pattern matching helpers
 */
interface MachineSchemaBase<D extends Record<string, Schema.Struct.Fields>, Brand> {
  /**
   * Per-variant schemas for fine-grained operations
   */
  readonly variants: VariantSchemas<D>;

  /**
   * Type guard: `OrderState.$is("Pending")(value)`
   */
  readonly $is: <Tag extends keyof D & string>(
    tag: Tag,
  ) => (u: unknown) => u is TaggedStructType<Tag, D[Tag]> & Brand;

  /**
   * Pattern matching (curried and uncurried)
   */
  readonly $match: {
    // Curried: $match(cases)(value)
    <R>(cases: MatchCases<D, Brand, R>): (value: VariantsUnion<D> & Brand) => R;
    // Uncurried: $match(value, cases)
    <R>(value: VariantsUnion<D> & Brand, cases: MatchCases<D, Brand, R>): R;
  };

  /**
   * Copy fields from `source` into the same variant, overriding with `fields`.
   * Preserves the specific variant subtype in the return.
   *
   * `fields` accepts fields common to all variants, so it works safely
   * when `S` is a generic type parameter (e.g., `<S extends MyState>`).
   *
   * @example
   * ```ts
   * // Per-variant field update — `fields` accepts that variant's fields
   * const next = MyState.Streaming.with(state, { draft: newDraft })
   *
   * // Cross-variant shared field — works with generic state
   * const updateQueue = <S extends MyState>(state: S, queue: Queue): S =>
   *   MyState.with(state, { queue })
   * ```
   */
  readonly with: <S extends VariantsUnion<D> & Brand, Name extends SharedKeys<D> = never>(
    source: S,
    fields?: Pick<SharedFields<D>, Name>,
  ) => S;
}

const serializableSchemas = new WeakSet<object>();

/** @internal Whether `State.serializable` made this schema. */
export const isSerializable = (schema: object): boolean => serializableSchemas.has(schema);

const replySchemaRegistry = new WeakMap<object, ReadonlyMap<string, Schema.Decoder<unknown>>>();

/** @internal */
export const getReplySchemas = (
  schema: object,
): ReadonlyMap<string, Schema.Decoder<unknown>> | undefined => replySchemaRegistry.get(schema);

// ============================================================================
// MachineStateSchema Type
// ============================================================================

/**
 * Schema-first state definition that provides:
 * - Schema for encode/decode/validate
 * - Variant constructors: `OrderState.Pending({ orderId: "x" })`
 * - Pattern matching: `$is`, `$match`
 * - Type inference: `typeof OrderState.Type`
 *
 * The D type parameter captures the definition, creating a unique brand
 * per distinct schema definition shape.
 */
export type MachineStateSchema<D extends Record<string, Schema.Struct.Fields>> = Schema.Codec<
  VariantsUnion<D> & FullStateBrand<D>,
  unknown
> &
  MachineSchemaBase<D, FullStateBrand<D>> &
  VariantConstructors<D, FullStateBrand<D>>;

/**
 * Schema-first event definition (same structure as state, different brand)
 *
 * The D type parameter captures the definition, creating a unique brand
 * per distinct schema definition shape.
 */
export type MachineEventSchema<D extends Record<string, Schema.Struct.Fields>> = Schema.Codec<
  VariantsUnion<D> & FullEventBrand<D>,
  unknown
> &
  MachineSchemaBase<D, FullEventBrand<D>> &
  VariantConstructors<D, FullEventBrand<D>>;

// ============================================================================
// Implementation
// ============================================================================

/**
 * Build a schema-first definition from a record of tag -> fields
 */
const RESERVED_DERIVE_KEYS = new Set(["_tag"]);

const buildMachineSchema = <D extends Record<string, Schema.Struct.Fields>>(
  definition: D,
): {
  schema: Schema.Schema<VariantsUnion<D>>;
  variants: VariantSchemas<D>;
  constructors: Record<string, (args: Record<string, unknown>) => Record<string, unknown>>;
  replySchemas: Map<string, Schema.Decoder<unknown>>;
  $is: <Tag extends string>(tag: Tag) => (u: unknown) => boolean;
  $match: (valueOrCases: unknown, maybeCases?: unknown) => unknown;
} => {
  // Build variant schemas
  const variants = {} as Record<string, Schema.TaggedStruct<string, Schema.Struct.Fields>>;
  const constructors = {} as Record<
    string,
    (args: Record<string, unknown>) => Record<string, unknown>
  >;
  const replySchemas = new Map<string, Schema.Decoder<unknown>>();

  for (const tag of Object.keys(definition)) {
    const fields = definition[tag];
    if (fields === undefined) continue;

    // Detect reply schema before passing to TaggedStruct
    if (ReplySchemaSymbol in fields) {
      const rs = (fields as Record<symbol, Schema.Decoder<unknown>>)[ReplySchemaSymbol];
      if (rs !== undefined) replySchemas.set(tag, rs);
    }

    const variantSchema = Schema.TaggedStruct(tag, fields);
    variants[tag] = variantSchema;

    // Create constructor that builds tagged struct directly
    // Like Data.taggedEnum, this doesn't validate at construction time
    // Use Schema.decode for validation when needed
    const fieldNames = new Set(Object.keys(fields));
    const hasFields = fieldNames.size > 0;

    if (hasFields) {
      // Non-empty: constructor function requiring args
      const constructor = (args: Record<string, unknown>) => ({ ...args, _tag: tag });
      constructor._tag = tag;
      constructor.with = (source: Record<string, unknown>, partial?: Record<string, unknown>) => {
        const result: Record<string, unknown> = { _tag: tag };
        for (const key of fieldNames) {
          if (key in source) result[key] = source[key];
        }
        if (partial !== undefined) {
          for (const [key, value] of Object.entries(partial)) {
            if (RESERVED_DERIVE_KEYS.has(key)) continue;
            if (!fieldNames.has(key)) continue;
            result[key] = value;
          }
        }
        return result;
      };
      constructors[tag] = constructor;
    } else {
      // Empty: plain value, not callable
      constructors[tag] = { _tag: tag, with: () => ({ _tag: tag }) } as never;
    }
  }

  // Build union schema from all variants
  const variantArray = Object.values(variants);
  if (variantArray.length === 0) {
    throw InvalidSchemaError.make({ message: "Schema must have at least one variant" });
  }

  // Schema.Union requires at least 2 members, handle single variant case
  let unionSchema: Schema.Top;
  if (variantArray.length === 1) {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- checked length above
    unionSchema = variantArray[0]!;
  } else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic schema union
    unionSchema = Schema.Union(variantArray as any);
  }

  // Type guard
  const $is =
    <Tag extends string>(tag: Tag) =>
    (u: unknown): boolean =>
      typeof u === "object" && u !== null && "_tag" in u && (u as { _tag: string })._tag === tag;

  // Pattern matching
  const $match = (valueOrCases: unknown, maybeCases?: unknown): unknown => {
    if (maybeCases !== undefined) {
      // Uncurried: $match(value, cases)
      const value = valueOrCases as { _tag: string };
      const cases = maybeCases as Record<string, (v: unknown) => unknown>;
      const handler = cases[value._tag];
      if (handler === undefined) {
        throw MissingMatchHandlerError.make({ tag: value._tag });
      }
      return handler(value);
    }
    // Curried: $match(cases) -> (value) => result
    const cases = valueOrCases as Record<string, (v: unknown) => unknown>;
    return (value: { _tag: string }): unknown => {
      const handler = cases[value._tag];
      if (handler === undefined) {
        throw MissingMatchHandlerError.make({ tag: value._tag });
      }
      return handler(value);
    };
  };

  return {
    schema: unionSchema as unknown as Schema.Schema<VariantsUnion<D>>,
    variants: variants as unknown as VariantSchemas<D>,
    constructors,
    replySchemas,
    $is,
    $match,
  };
};

/**
 * Internal helper to create a machine schema (shared by State and Event).
 * Builds the schema object with variants, constructors, $is, and $match.
 */
const createMachineSchema = <D extends Record<string, Schema.Struct.Fields>>(
  definition: D,
  toCodec: (schema: Schema.Schema<VariantsUnion<D>>) => object = (schema) => schema,
) => {
  const { schema, variants, constructors, replySchemas, $is, $match } =
    buildMachineSchema(definition);
  // Union-level with: dispatch to per-variant with based on _tag
  const withFn = (source: { _tag: string }, partial?: Record<string, unknown>) => {
    const ctor = constructors[source._tag];
    if (ctor === undefined) {
      throw MissingMatchHandlerError.make({ tag: source._tag });
    }
    const fn = (ctor as { with?: (s: object, p?: object) => object }).with;
    if (fn === undefined) {
      throw MissingMatchHandlerError.make({ tag: source._tag });
    }
    return fn(source, partial);
  };

  const machineSchema = Object.assign(Object.create(toCodec(schema)), {
    variants,
    $is,
    $match,
    with: withFn,
    ...constructors,
  });
  replySchemaRegistry.set(machineSchema, replySchemas);
  return machineSchema;
};

/**
 * Create a schema-first State definition.
 *
 * The schema's definition type D creates a unique brand, preventing
 * accidental use of constructors from different state schemas
 * (unless they have identical definitions).
 *
 * @example
 * ```ts
 * const OrderState = State({
 *   Pending: { orderId: Schema.String },
 *   Shipped: { trackingId: Schema.String },
 * })
 *
 * type OrderState = typeof OrderState.Type
 *
 * // Construct
 * const s = OrderState.Pending({ orderId: "123" })
 *
 * // Pattern match
 * OrderState.$match(s, {
 *   Pending: (v) => v.orderId,
 *   Shipped: (v) => v.trackingId,
 * })
 *
 * // Validate
 * Schema.decodeUnknownSync(OrderState)(rawJson)
 * ```
 */
interface MakeState {
  <const D extends Record<string, Schema.Struct.Fields>>(definition: D): MachineStateSchema<D>;
  /**
   * With `shared`, every state has these fields, before its own. A state that declares one of
   * them again keeps its own schema for it.
   *
   * @example
   * ```ts
   * const OrderState = State(
   *   { Editing: {}, Paying: { amount: Schema.Finite } },
   *   { shared: { orderId: Schema.String } },
   * )
   * OrderState.Paying.with(state, { amount: 5 }) // copies `orderId`
   * ```
   */
  <const D extends Record<string, Schema.Struct.Fields>, const Shared extends Schema.Struct.Fields>(
    definition: D,
    options: { readonly shared: Shared },
  ): MachineStateSchema<WithShared<D, Shared>>;
}

const mergeShared = (
  definition: Record<string, Schema.Struct.Fields>,
  options: { readonly shared: Schema.Struct.Fields } | undefined,
): Record<string, Schema.Struct.Fields> => {
  if (options === undefined) return definition;
  const { shared } = options;
  return Object.fromEntries(
    Object.entries(definition).map(([tag, fields]) => [tag, { ...shared, ...fields }]),
  );
};

/** Fields whose encoded form is not JSON: the property in the error names the problem. */
type NotJson<Fields extends Schema.Struct.Fields> = {
  readonly [F in keyof Fields as Fields[F]["Encoded"] extends Schema.Json ? never : F]: {
    readonly "the encoded form of this field must be JSON": never;
  };
};

/**
 * A state definition whose encoded form is JSON: `Schema.encodeEffect(MyState)` gives a
 * `Schema.Json`, and decoding it gives the same state.
 */
export type SerializableStateSchema<D extends Record<string, Schema.Struct.Fields>> =
  MachineStateSchema<D> & { readonly Encoded: Schema.Json };

interface MakeSerializableState {
  <const D extends Record<string, Schema.Struct.Fields>>(
    definition: D & { readonly [K in keyof D]: NotJson<D[K]> },
  ): SerializableStateSchema<D>;
  <const D extends Record<string, Schema.Struct.Fields>, const Shared extends Schema.Struct.Fields>(
    definition: D & { readonly [K in keyof D]: NotJson<D[K]> },
    options: { readonly shared: Shared & NotJson<Shared> },
  ): SerializableStateSchema<WithShared<D, Shared>>;
}

/**
 * `State` for a state that leaves the process: a snapshot, a message, a devtool.
 *
 * A field must encode to JSON. A field that does not is a type error, and what the types
 * cannot show (`Schema.Any`, a nested `undefined`) throws here, with its path, and not when a
 * snapshot is written or read. The encoded form is the one of `State`, except that a number
 * can be `NaN` or infinite.
 */
const serializable = ((
  definition: Record<string, Schema.Struct.Fields>,
  options?: { readonly shared: Schema.Struct.Fields },
) => {
  const merged = mergeShared(definition, options);
  for (const [tag, fields] of Object.entries(merged)) {
    const notJson = findNotJson(Schema.TaggedStruct(tag, fields).ast);
    if (notJson !== undefined) {
      throw InvalidSchemaError.make({
        message: `State.serializable: ${tag}${notJson}, which JSON cannot carry`,
      });
    }
  }
  const schema = createMachineSchema(merged, Schema.toCodecJson);
  serializableSchemas.add(schema);
  return schema;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the overloads give the type
}) as any as MakeSerializableState;

const makeState = ((
  definition: Record<string, Schema.Struct.Fields>,
  options?: { readonly shared: Schema.Struct.Fields },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the overloads give the type
) => createMachineSchema(mergeShared(definition, options))) as any as MakeState;

// @effect-diagnostics-next-line missingPipeableSignature:off -- the second argument is options, not data
export const State = Object.assign(makeState, { serializable });

/**
 * Create a schema-first Event definition.
 *
 * The schema's definition type D creates a unique brand, preventing
 * accidental use of constructors from different event schemas
 * (unless they have identical definitions).
 *
 * Use `Event.reply(fields, replySchema)` to define events that support
 * typed `ask()` replies.
 *
 * @example
 * ```ts
 * const OrderEvent = Event({
 *   Ship: { trackingId: Schema.String },
 *   Cancel: {},
 *   GetTotal: Event.reply({}, Schema.Number),
 * })
 *
 * type OrderEvent = typeof OrderEvent.Type
 *
 * // Construct
 * const e = OrderEvent.Ship({ trackingId: "abc" })
 *
 * // Typed ask
 * const total = yield* actor.ask(OrderEvent.GetTotal) // number
 * ```
 */
const EventImpl = <const D extends Record<string, Schema.Struct.Fields>>(
  definition: D,
): MachineEventSchema<D> => createMachineSchema(definition) as MachineEventSchema<D>;

/**
 * Annotate event fields with a reply schema.
 * Events defined with `Event.reply(fields, replySchema)` enable typed `ask()`.
 */
const replyFieldsFn = <F extends Schema.Struct.Fields, RS extends Schema.Schema<unknown>>(
  fields: F,
  replySchema: RS,
): ReplyFields<F, RS> => {
  const annotated = { ...fields } as ReplyFields<F, RS>;
  Object.defineProperty(annotated, ReplySchemaSymbol, {
    value: replySchema,
    enumerable: false,
    writable: false,
  });
  return annotated;
};

export const Event = Object.assign(EventImpl, { reply: replyFieldsFn });
