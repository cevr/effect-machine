import { Cause, Deferred, Effect, Exit, Option, Scope, Stream, SubscriptionRef } from "effect";
import { dual } from "effect/Function";

import type { ActorRef } from "./actor.js";
import * as Machine from "./machine.js";

import { ActorHostClosedError, ActorHostOccupiedError } from "./errors.js";

export { ActorHostClosedError, ActorHostOccupiedError } from "./errors.js";

export interface ActorHost<
  Input,
  S extends { readonly _tag: string },
  E,
  Output,
  Failure,
  HostInput = void,
> {
  /**
   * Register in the current scope. Wait for acquisition; interrupt if this generation closes.
   *
   * A factory cause made only of typed failures reaches consumers through `acquire`, and the
   * host then waits until its generation closes. A cause with a defect or an interruption ends
   * `host` with that cause, its typed failures made defects. A closed host service or an
   * occupied slot is a defect.
   */
  readonly host: (
    input: Input,
    hostInput: HostInput,
  ) => Effect.Effect<ActorRef<S, E, Output>, never, Scope.Scope>;
  /** Wait for a matching generation. Caller cancellation does not cancel actor startup. */
  readonly acquire: (
    input: Input,
  ) => Effect.Effect<ActorRef<S, E, Output>, Failure | ActorHostClosedError>;
}

/**
 * A lazy actor whose lifetime belongs to its host scope, not its consumers.
 *
 * Call `host` from a machine's state-scoped spawn handler. Call `acquire` from
 * consumers. The first matching consumer supplies the spawn input. Identity
 * values match with Object.is. Host data is a separate factory argument owned by
 * the registered generation; consumers cannot replace it.
 * The factory captures the services at make time;
 * its Scope and ActorScope always belong to the hosting generation. The actor
 * starts before publication, including factories that use Machine.spawn.
 */
export const make = Effect.fn("effect-machine.actorHost.make")(function* <
  Input,
  S extends { readonly _tag: string },
  E,
  Output,
  Failure,
  R,
  HostInput = void,
>(options: {
  readonly identity: (input: Input) => unknown;
  readonly spawn: (
    input: Input,
    hostInput: HostInput,
  ) => Effect.Effect<ActorRef<S, E, Output>, Failure, R>;
}) {
  type Actor = ActorRef<S, E, Output>;
  interface Entry {
    readonly identity: unknown;
    readonly scope: Scope.Closeable;
    readonly requested: Deferred.Deferred<Input>;
    readonly actor: Deferred.Deferred<Actor, Failure | ActorHostClosedError>;
    readonly closed: Deferred.Deferred<void>;
  }
  const services = yield* Effect.context<Exclude<R, Scope.Scope>>();
  const current = yield* SubscriptionRef.make(Option.none<Entry>());
  const closed = yield* Deferred.make<void>();
  const failClosed = Effect.fail(ActorHostClosedError.make({}));
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Deferred.succeed(closed, undefined);
      const entry = yield* SubscriptionRef.get(current);
      if (Option.isSome(entry)) yield* Scope.close(entry.value.scope, Exit.void);
    }),
  );

  const awaitActor = (entry: Entry): Effect.Effect<Actor, Failure | ActorHostClosedError> =>
    Effect.raceFirst(
      Deferred.await(entry.actor),
      Deferred.await(entry.closed).pipe(Effect.andThen(failClosed)),
    ).pipe(
      Effect.flatMap((actor) =>
        Deferred.isDone(entry.closed).pipe(
          Effect.flatMap((ended) => {
            if (ended) return failClosed;
            return Effect.succeed(actor);
          }),
        ),
      ),
    );

  const host: ActorHost<Input, S, E, Output, Failure, HostInput>["host"] = Effect.fn(
    "effect-machine.actorHost.host",
  )((input, hostInput) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (yield* Deferred.isDone(closed)) return yield* Effect.die(ActorHostClosedError.make({}));
        const generation = yield* Scope.fork(yield* Scope.Scope);
        const entry: Entry = {
          identity: options.identity(input),
          scope: generation,
          requested: yield* Deferred.make<Input>(),
          actor: yield* Deferred.make<Actor, Failure | ActorHostClosedError>(),
          closed: yield* Deferred.make<void>(),
        };
        yield* Scope.addFinalizer(
          generation,
          SubscriptionRef.update(current, (value) => {
            if (Option.isSome(value) && value.value === entry) return Option.none();
            return value;
          }),
        );
        const scope = yield* Scope.fork(generation);
        // Publish closure before startup cancellation; retire the entry after actor cleanup.
        yield* Scope.addFinalizer(
          generation,
          Deferred.succeed(entry.closed, undefined).pipe(
            Effect.andThen(Deferred.fail(entry.actor, ActorHostClosedError.make({}))),
          ),
        );
        const registered = yield* SubscriptionRef.modify(current, (value) => {
          if (
            Option.isSome(value) ||
            Deferred.isDoneUnsafe(closed) ||
            Deferred.isDoneUnsafe(entry.closed)
          ) {
            return [false, value];
          }
          return [true, Option.some(entry)];
        });
        if (!registered) {
          const serviceClosed = yield* Deferred.isDone(closed);
          const ownGenerationClosed = yield* Deferred.isDone(entry.closed);
          yield* Scope.close(generation, Exit.void);
          if (serviceClosed) return yield* Effect.die(ActorHostClosedError.make({}));
          if (ownGenerationClosed) return yield* Effect.interrupt;
          return yield* Effect.die(ActorHostOccupiedError.make({}));
        }
        yield* Effect.forkIn(
          Deferred.complete(
            entry.actor,
            Deferred.await(entry.requested).pipe(
              Effect.flatMap((requested) =>
                Machine.scoped(
                  options.spawn(requested, hostInput).pipe(Effect.tap((actor) => actor.start)),
                ),
              ),
              Scope.provide(scope),
              Effect.provideContext(services),
            ),
          ),
          scope,
        );
        // Consumers receive a typed factory failure through `acquire`, so the host parks until
        // its own generation closes. A closure of this generation interrupts at once. A cause
        // with a defect or an interruption propagates with its typed failures made defects.
        return yield* restore(
          awaitActor(entry).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasDies(cause) || Cause.hasInterrupts(cause)) {
                const reasons = cause.reasons.map((reason): Cause.Die | Cause.Interrupt => {
                  if (Cause.isFailReason(reason)) {
                    return Cause.makeDieReason(reason.error).annotate(
                      Cause.reasonAnnotations(reason),
                    );
                  }
                  return reason;
                });
                return Effect.failCause(Cause.fromReasons<never>(reasons));
              }
              return Deferred.await(entry.closed).pipe(Effect.andThen(Effect.interrupt));
            }),
          ),
        );
      }),
    ),
  );
  const acquire: ActorHost<Input, S, E, Output, Failure, HostInput>["acquire"] = Effect.fn(
    "effect-machine.actorHost.acquire",
  )((input) =>
    Effect.raceFirst(
      Effect.gen(function* () {
        const identity = options.identity(input);
        const entry = yield* SubscriptionRef.changes(current).pipe(
          Stream.filter(Option.isSome),
          Stream.map((value) => value.value),
          Stream.filter((value) => Object.is(value.identity, identity)),
          Stream.runHead,
          Effect.flatMap(Option.match({ onNone: () => failClosed, onSome: Effect.succeed })),
        );
        yield* Deferred.succeed(entry.requested, input);
        return yield* awaitActor(entry);
      }),
      Deferred.await(closed).pipe(Effect.andThen(failClosed)),
    ),
  );
  return { host, acquire } satisfies ActorHost<Input, S, E, Output, Failure, HostInput>;
});

/**
 * Run `handler` with the output of a hosted actor, then keep the actor. The actor stays for its
 * consumers, with its final state, until the scope of the host closes.
 *
 * An actor that is stopped has no output, so `handler` does not run. A defect of the actor is a
 * defect here.
 *
 * @example
 * ```ts
 * payingHost.host(lease).pipe(ActorHost.onOutput((output) => checkout.send(Event.Paid(output))))
 * ```
 */
export const onOutput: {
  <Output, A, Failure, Services>(
    handler: (output: Output) => Effect.Effect<A, Failure, Services>,
  ): <S extends { readonly _tag: string }, E, HostFailure, HostServices>(
    hosted: Effect.Effect<ActorRef<S, E, Output>, HostFailure, HostServices>,
  ) => Effect.Effect<never, Failure | HostFailure, Services | HostServices>;
  <S extends { readonly _tag: string }, E, Output, HostFailure, HostServices, A, Failure, Services>(
    hosted: Effect.Effect<ActorRef<S, E, Output>, HostFailure, HostServices>,
    handler: (output: Output) => Effect.Effect<A, Failure, Services>,
  ): Effect.Effect<never, Failure | HostFailure, Services | HostServices>;
} = dual(
  2,
  <S extends { readonly _tag: string }, E, Output, HostFailure, HostServices, A, Failure, Services>(
    hosted: Effect.Effect<ActorRef<S, E, Output>, HostFailure, HostServices>,
    handler: (output: Output) => Effect.Effect<A, Failure, Services>,
  ): Effect.Effect<never, Failure | HostFailure, Services | HostServices> =>
    Effect.gen(function* () {
      const actor = yield* hosted;
      const exit = yield* actor.awaitExit;
      if (exit._tag === "Final") yield* handler(exit.output);
      if (exit._tag === "Defect") return yield* Effect.die(Cause.squash(exit.cause));
      return yield* Effect.never;
    }),
);
