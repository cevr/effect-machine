/**
 * Typed error classes for effect-machine.
 *
 * All errors extend Schema.TaggedError for:
 * - Type-safe catching via Effect.catchTag
 * - Serialization support
 * - Composable error handling
 *
 * @module
 */
import { Schema } from "effect";

/** Attempted to spawn/restore actor with ID already in use */
export class DuplicateActorError extends Schema.TaggedError<DuplicateActorError>()(
  "DuplicateActorError",
  { actorId: Schema.String },
) {}

/** State/Event schema has no variants */
export class InvalidSchemaError extends Schema.TaggedError<InvalidSchemaError>()(
  "InvalidSchemaError",
  { message: Schema.String },
) {}

/** `.final` names a state that already has handlers */
export class FinalStateError extends Schema.TaggedError<FinalStateError>()("FinalStateError", {
  tag: Schema.String,
  message: Schema.String,
}) {}

/** $match called with missing handler for tag */
export class MissingMatchHandlerError extends Schema.TaggedError<MissingMatchHandlerError>()(
  "MissingMatchHandlerError",
  { tag: Schema.String },
) {}

/** Assertion failed in testing utilities */
export class AssertionError extends Schema.TaggedError<AssertionError>()("AssertionError", {
  message: Schema.String,
}) {}

/** Actor was stopped while a call/ask was pending */
export class ActorStoppedError extends Schema.TaggedError<ActorStoppedError>()(
  "ActorStoppedError",
  { actorId: Schema.String },
) {}

/** ask() was used but the transition handler did not call reply */
export class NoReplyError extends Schema.TaggedError<NoReplyError>()("NoReplyError", {
  actorId: Schema.String,
  eventTag: Schema.String,
}) {}

/** `Machine.outcome` got a function that no `.invoke` of the machine runs */
export class InvokeNotFoundError extends Schema.TaggedError<InvokeNotFoundError>()(
  "InvokeNotFoundError",
  { message: Schema.String },
) {}

/** A state has no handler for an event, and the machine has the policy `onUnhandled: "fail"` */
export class UnhandledEventError extends Schema.TaggedError<UnhandledEventError>()(
  "UnhandledEventError",
  { state: Schema.String, event: Schema.String },
) {}

/** Persistence adapter operation failed */
export class PersistenceError extends Schema.TaggedError<PersistenceError>()("PersistenceError", {
  message: Schema.String,
}) {}

/** Optimistic locking failure — stored version doesn't match expected */
export class VersionConflictError extends Schema.TaggedError<VersionConflictError>()(
  "VersionConflictError",
  { expected: Schema.Finite, actual: Schema.Finite },
) {}

/** The owning state or the host service closed before acquisition completed. */
export class ActorHostClosedError extends Schema.TaggedError<ActorHostClosedError>()(
  "ActorHostClosedError",
  {},
) {}

/** A host can own only one state generation at a time. */
export class ActorHostOccupiedError extends Schema.TaggedError<ActorHostOccupiedError>()(
  "ActorHostOccupiedError",
  {},
) {}
