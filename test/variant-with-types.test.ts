/**
 * Type-level tests for `Variant.with` and the union-level `with`.
 *
 * Each `@ts-expect-error` is a call that must not compile. `tsc` reports one that
 * compiles, so `bun run typecheck` runs this file.
 */
import { Effect, Schema } from "effect";
import { Event, Machine, State } from "../src/index.js";

const DownloadState = State({
  Idle: {},
  Active: { url: Schema.String, bytes: Schema.Finite },
  Paused: {
    url: Schema.String,
    bytes: Schema.Finite,
    reason: Schema.optional(Schema.String),
    next: Schema.UndefinedOr(Schema.String),
  },
  Failed: { url: Schema.String, message: Schema.String },
  Archived: { url: Schema.Finite },
});
type DownloadState = typeof DownloadState.Type;
type Variant<Tag extends DownloadState["_tag"]> = Extract<DownloadState, { _tag: Tag }>;

const UploadState = State({
  Idle: {},
  Active: { url: Schema.String, bytes: Schema.Finite, file: Schema.String },
});

const DownloadEvent = Event({
  Start: { url: Schema.String },
  Retry: { url: Schema.String, delay: Schema.Finite },
});
type DownloadEvent = typeof DownloadEvent.Type;

declare const active: Variant<"Active">;
declare const paused: Variant<"Paused">;
declare const failed: Variant<"Failed">;
declare const idle: Variant<"Idle">;
declare const download: DownloadState;
declare const activeOrPaused: Variant<"Active" | "Paused">;
declare const activeOrFailed: Variant<"Active" | "Failed">;
declare const upload: Extract<typeof UploadState.Type, { _tag: "Active" }>;
declare const start: Extract<DownloadEvent, { _tag: "Start" }>;
declare const maybe: string | undefined;

export const legal = () => [
  // The source gives every field
  DownloadState.Active.with(active),
  DownloadState.Active.with(paused),
  DownloadState.Active.with(activeOrPaused),
  // `fields` replaces some, or gives what the source does not have
  DownloadState.Active.with(active, { bytes: 1 }),
  DownloadState.Failed.with(active, { message: "offline" }),
  DownloadState.Active.with(activeOrFailed, { bytes: 0 }),
  // `fields` replaces a source field of another type
  DownloadState.Archived.with(active, { url: 1 }),
  // An optional field can be left out or given
  DownloadState.Paused.with(active, { next: undefined }),
  DownloadState.Paused.with(active, { next: maybe, reason: maybe }),
  // A copy that was changed with a spread is still a state
  DownloadState.Active.with({ ...active, bytes: 1 }),
  // An empty variant takes any state of its schema
  DownloadState.Idle.with(download),
  DownloadState.Idle.with(idle),
  // A state without its tag is still a state
  (source: Omit<Variant<"Active" | "Paused">, "_tag">) =>
    DownloadState.Failed.with(source, { message: "offline" }),
  // The source of a helper can be generic
  <S extends Variant<"Active" | "Paused">>(source: S) => DownloadState.Active.with(source),
  <S extends Variant<"Active" | "Paused">>(source: S) =>
    DownloadState.Failed.with(source, { message: "offline" }),
  // `$match` gives states
  DownloadState.$match(download, {
    Idle: (value) => value._tag.length,
    Active: (value) => DownloadState.Active.with(value).bytes,
    Paused: (value) => DownloadState.Active.with(value).bytes,
    Failed: (value) => DownloadState.Failed.with(value).message.length,
    Archived: (value) => value.url,
  }),
  DownloadEvent.Retry.with(start, { delay: 1 }),
];

export const missingField = () => [
  // @ts-expect-error - `message` is not in the source
  DownloadState.Failed.with(active),
  // @ts-expect-error - `message` is not in the source and not in `fields`
  DownloadState.Failed.with(active, { url: "/a" }),
  // @ts-expect-error - `message` is not in the source and not in `fields`
  DownloadState.Failed.with(active, {}),
  // @ts-expect-error - one member of the source's union has no `bytes`
  DownloadState.Active.with(activeOrFailed),
  // @ts-expect-error - `next` accepts `undefined`, but it must be there
  DownloadState.Paused.with(active, { reason: "user" }),
  // @ts-expect-error - a generic source that has no `message`
  <S extends Variant<"Active" | "Paused">>(source: S) => DownloadState.Failed.with(source),
  // @ts-expect-error - `delay` is not in the source
  DownloadEvent.Retry.with(start),
];

export const wrongFieldType = () => [
  // @ts-expect-error - `message` is a string
  DownloadState.Failed.with(active, { message: 1 }),
  // @ts-expect-error - `url` is a number in `Archived` and a string in the source
  DownloadState.Archived.with(active),
  // @ts-expect-error - a required field cannot become `undefined`
  DownloadState.Active.with(active, { url: undefined }),
  // @ts-expect-error - a required field cannot become `undefined`
  DownloadState.Active.with(active, { url: maybe }),
  // @ts-expect-error - `Failed` has no field `mesage`
  DownloadState.Failed.with(failed, { mesage: "offline" }),
  // @ts-expect-error - `Active` has no field `message`; a spread cannot be told from a typo
  DownloadState.Active.with(active, { ...failed }),
];

export const wrongSource = () => [
  // @ts-expect-error - a state of another schema, with all the fields
  DownloadState.Active.with(upload),
  // @ts-expect-error - a state of another schema
  DownloadState.Failed.with(upload, { message: "offline" }),
  // @ts-expect-error - a state of another schema
  DownloadState.Idle.with(upload),
  // @ts-expect-error - a plain object with all the fields
  DownloadState.Active.with({ url: "/a", bytes: 1 }),
  // @ts-expect-error - a plain object
  DownloadState.Idle.with({}),
  // @ts-expect-error - an event is not a state
  DownloadState.Failed.with(start, { message: "offline" }),
];

const ScreenState = State({
  Editing: { queue: Schema.Array(Schema.String), note: Schema.String },
  Sending: { queue: Schema.Array(Schema.String), note: Schema.UndefinedOr(Schema.String) },
});
type ScreenState = typeof ScreenState.Type;
declare const screen: ScreenState;

export const unionLevel = () => [
  ScreenState.with(screen),
  ScreenState.with(screen, { queue: ["a"], note: "n" }),
  <S extends ScreenState>(source: S): S => ScreenState.with(source, { queue: [] }),
  // @ts-expect-error - `queue` is an array of strings
  ScreenState.with(screen, { queue: 1 }),
  // @ts-expect-error - `note` is required in `Editing`
  ScreenState.with(screen, { note: undefined }),
  // @ts-expect-error - a plain object is not a state
  ScreenState.with({ _tag: "Editing", queue: [], note: "" }),
];

const JobState = State({
  Queued: { id: Schema.String },
  Running: { id: Schema.String },
  Closed: { id: Schema.String, reason: Schema.String },
});
const JobEvent = Event({
  Begin: {},
  Close: { reason: Schema.String },
  Closing: { reason: Schema.String, at: Schema.Finite },
});

// The state that each kind of handler gets can be the source of `with`
export const handlers = Machine.make({
  state: JobState,
  event: JobEvent,
  initial: JobState.Queued({ id: "a" }),
})
  .on(JobState.Queued, JobEvent.Begin, ({ state }) => JobState.Running.with(state))
  .on([JobState.Queued, JobState.Running], JobEvent.Close, ({ state, event }) =>
    JobState.Closed.with(state, { reason: event.reason }),
  )
  .when(
    JobState.Running,
    JobEvent.Begin,
    ({ state }) => state.id === "",
    ({ state }) => JobState.Running.with(state),
  )
  .reenter(JobState.Running, JobEvent.Begin, ({ state }) => JobState.Running.with(state))
  .onAny(JobEvent.Close, ({ state, event }) =>
    JobState.Closed.with(state, { reason: event.reason }),
  )
  .whenAny(
    JobEvent.Closing,
    ({ state }) => state._tag !== "Closed",
    ({ state, event }) => JobState.Closed.with(state, { reason: event.reason }),
  )
  .from([JobState.Queued, JobState.Running], (scope) =>
    scope.on(JobEvent.Closing, ({ state, event }) =>
      JobState.Closed.with(state, { reason: event.reason }),
    ),
  )
  .task(JobState.Running, ({ state }) => Effect.succeed(JobState.Running.with(state).id), {
    onSuccess: (reason, { state }) =>
      JobEvent.Close({ reason: JobState.Running.with(state).id + reason }),
  })
  .immediateWhen(
    JobState.Queued,
    ({ state }) => state.id === "",
    ({ state }) => JobState.Closed.with(state, { reason: "no id" }),
  );
