// @effect-diagnostics anyUnknownInErrorContext:off
/**
 * Shared runtime kernel for machine event processing.
 *
 * Provides a single-queue event loop with:
 * - Sequential event processing (no split-mailbox race)
 * - Postpone buffer with drain-on-state-change (gen_statem)
 * - Background effect lifecycle (under actorScope fault boundary)
 * - Spawn effect lifecycle (per-state scope)
 * - Final state detection → stop
 * - Reply settlement (call/ask Deferreds)
 * - Reply schema validation
 * - Lifecycle hooks for actor-specific concerns (inspection, listeners, etc.)
 * - RuntimeExit with exit reason (Final/Stopped/Defect) via exitDeferred
 *
 * Used by entity-machine and local actor (actor.ts delegates here).
 *
 * @internal
 */
import {
  Cause,
  Deferred,
  Effect,
  ErrorReporter,
  Exit,
  Fiber,
  PubSub,
  Queue,
  Ref,
  Schema,
  Scope,
  SubscriptionRef,
} from "effect";
import { dual } from "effect/Function";

import type { Machine, MachineRef } from "../machine.js";
import type { ActorRef, ActorSystemService, TransitionInfo } from "../actor.js";
import { ActorSystem as ActorSystemTag } from "../actor.js";
import type { ProcessEventHooks, ProcessEventResult } from "./transition.js";
import {
  enterState,
  hasEntryWork,
  processEventCoreImmediate,
  shouldPostpone,
} from "./transition.js";
import { makeEventAdvancement } from "./event-advancement.js";
import { ActorStoppedError, NoReplyError } from "../errors.js";
import { INTERNAL_INIT_EVENT, isEffect } from "./utils.js";
import type { DefectPhase } from "../supervision.js";

// ============================================================================
// QueuedEvent — unified type for all event loop consumers
// ============================================================================

/** @internal */
export type RuntimeQueuedEvent<S, E> =
  | {
      readonly _tag: "send";
      readonly event: E;
      /**
       * The state scope of the entry that sent this event (a task result or a fired
       * timeout). The loop drops the event if that entry has ended at dequeue.
       */
      readonly owner?: Scope.Scope;
    }
  | {
      readonly _tag: "sendWait";
      readonly event: E;
      readonly done: Deferred.Deferred<void, unknown>;
    }
  | {
      readonly _tag: "call";
      readonly event: E;
      readonly reply: Deferred.Deferred<ProcessEventResult<S, E>, ActorStoppedError>;
    }
  | {
      readonly _tag: "ask";
      readonly event: E;
      readonly reply: Deferred.Deferred<unknown, NoReplyError | ActorStoppedError>;
    }
  | {
      readonly _tag: "drain";
      readonly done: Deferred.Deferred<void>;
    };

interface DeferredReply {
  readonly deferred: Deferred.Deferred<unknown, NoReplyError | ActorStoppedError>;
  readonly schema: Schema.Decoder<unknown> | undefined;
}

// ============================================================================
// Cell resources — stable across runtime generations
// ============================================================================

/**
 * Resources owned by the actor or entity cell.
 * Their identity stays stable for the runtime lifetime.
 * @internal
 */
export interface RuntimeCellResources<S, E> {
  readonly stateRef: SubscriptionRef.SubscriptionRef<S>;
  readonly latestTransitionRef: SubscriptionRef.SubscriptionRef<TransitionInfo<S, E> | undefined>;
  readonly eventQueue: Queue.Queue<RuntimeQueuedEvent<S, E>>;
  readonly stoppedRef: Ref.Ref<boolean>;
  /**
   * Doorbells that the runtime rings after it writes state. Each one wakes a reader of the
   * state ref's publication and ignores the state argument. Add a state listener only through
   * `subscribeToState`, never directly.
   */
  readonly listeners: Set<(state: S) => void>;
}

const toEffect = <A, R>(value: A | Effect.Effect<A, never, R>): Effect.Effect<A, never, R> => {
  if (isEffect(value)) return value;
  return Effect.succeed(value);
};

/** Call a host callback without letting its defect fail the runtime. */
const callIsolated = <S>(callback: (state: S) => void, state: S): void => {
  // Host callbacks can throw. Each callback must stay isolated from the actor runtime.
  // eslint-disable-next-line effect/noTryCatch
  try {
    callback(state);
  } catch {
    // Listener defects must not fail the runtime.
  }
};

/**
 * Write a ref that only the runtime writes. `SubscriptionRef.set` also takes the write permit of
 * the ref, which one writer does not need.
 */
const writeRef = <A>(ref: SubscriptionRef.SubscriptionRef<A>, value: A): void => {
  ref.value = value;
  PubSub.publishUnsafe(ref.pubsub, value);
};

/** Ring every doorbell in `listeners` after a write of `state`. */
export const notifyStateListeners: {
  <S>(state: S): (listeners: Set<(state: S) => void>) => void;
  <S>(listeners: Set<(state: S) => void>, state: S): void;
} = dual(2, <S>(listeners: Set<(state: S) => void>, state: S): void => {
  for (const listener of listeners) callIsolated(listener, state);
});

/**
 * Call `listener` with each state written to `stateRef` after this call, in write order, once
 * per write and per registration. Every state observer that takes a callback (`ActorRef`,
 * `ActorClient` and `self.client`) subscribes through this function.
 *
 * Like the waits, the states come from the state ref's own publication: the listener owns a
 * subscription to it, and `listeners` holds only a doorbell that drains that subscription. A
 * drain never starts inside a running one (a send from the callback can notify again), so the
 * running drain delivers the newer state after the callback returns. A late or repeated ring
 * therefore cannot reorder or repeat states. The same function subscribed twice is two
 * registrations: it gets each write twice, and each unsubscribe ends one of them.
 *
 * @internal
 */
export const subscribeToState: {
  <S>(
    listeners: Set<(state: S) => void>,
    listener: (state: S) => void,
  ): (stateRef: SubscriptionRef.SubscriptionRef<S>) => () => void;
  <S>(
    stateRef: SubscriptionRef.SubscriptionRef<S>,
    listeners: Set<(state: S) => void>,
    listener: (state: S) => void,
  ): () => void;
} = dual(
  3,
  <S>(
    stateRef: SubscriptionRef.SubscriptionRef<S>,
    listeners: Set<(state: S) => void>,
    listener: (state: S) => void,
  ): (() => void) => {
    const scope = Scope.makeUnsafe();
    const states = Effect.runSync(Scope.provide(scope)(PubSub.subscribe(stateRef.pubsub)));
    let active = true;
    let draining = false;
    // This subscription has one reader and no limit, so its buffer can be read without a fiber.
    // The buffer holds later writes only: the replayed current state is in `replayWindow`. After
    // an unsubscribe it is empty.
    const takePending = (): Array<S> => states.subscription.pollUpTo(Number.MAX_SAFE_INTEGER);
    const drain = (): void => {
      if (draining) return;
      draining = true;
      for (let pending = takePending(); pending.length > 0; pending = takePending()) {
        for (const state of pending) {
          if (!active) break;
          callIsolated(listener, state);
        }
      }
      draining = false;
    };
    listeners.add(drain);
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(drain);
      Effect.runSync(Scope.close(scope, Exit.void));
    };
  },
);

// ============================================================================
// Runtime interface
// ============================================================================

/** Internal exit reason for one runtime generation. */
export type RuntimeExit<S> =
  | { readonly _tag: "Final"; readonly state: S }
  | { readonly _tag: "Stopped" }
  | { readonly _tag: "Defect"; readonly cause: Cause.Cause<unknown>; readonly phase: DefectPhase };

const RuntimeExit = {
  Final: <S>(state: S): RuntimeExit<S> => ({ _tag: "Final", state }),
  Stopped: { _tag: "Stopped" } as const,
  Defect: <S = never>(cause: Cause.Cause<unknown>, phase: DefectPhase): RuntimeExit<S> => ({
    _tag: "Defect",
    cause,
    phase,
  }),
};

/** Spawn-time reporters and lifecycle owner context for one failure report. */
interface LifecycleFailureReport {
  readonly reporters: ReadonlySet<ErrorReporter.ErrorReporter>;
  readonly actorId: string;
  readonly generation: number;
  /**
   * `restart` marks a supervision step that failed before a new generation existed.
   * `recovery` marks a cold-start recovery that failed before the first generation ran.
   */
  readonly phase: DefectPhase | "restart" | "recovery";
}

/**
 * Report a failure that an actor lifecycle owner settles. The reporters come
 * from the spawn context, not from whichever fiber closes the actor.
 * @internal
 */
export const reportLifecycleFailure: {
  (report: LifecycleFailureReport): (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
  (cause: Cause.Cause<unknown>, report: LifecycleFailureReport): Effect.Effect<void>;
} = dual(2, (cause: Cause.Cause<unknown>, report: LifecycleFailureReport): Effect.Effect<void> => {
  if (report.reporters.size === 0 || Cause.hasInterruptsOnly(cause)) return Effect.void;
  return ErrorReporter.report(cause).pipe(
    Effect.annotateLogs({
      "effect_machine.actor.id": report.actorId,
      "effect_machine.actor.generation": report.generation,
      "effect_machine.defect.phase": report.phase,
    }),
    Effect.provideService(ErrorReporter.CurrentErrorReporters, report.reporters),
    // Reporters are host callbacks. A throwing reporter must not stop lifecycle settlement.
    Effect.ignoreCause,
  );
});

/** @internal */
export interface RuntimeHandle<S, E> {
  /** Enqueue a fire-and-forget event */
  readonly send: (event: E) => Effect.Effect<void>;
  /** Enqueue event and wait for processing to complete (for RPC Send). Fails on defect. */
  readonly sendWait: (event: E) => Effect.Effect<void, unknown>;
  /** Enqueue an event and return its processing result. */
  readonly call: (event: E) => Effect.Effect<ProcessEventResult<S, E>, ActorStoppedError>;
  /** Enqueue an ask event, returns the reply value */
  readonly ask: (event: E) => Effect.Effect<unknown, NoReplyError | ActorStoppedError>;
  /** Process queued events and stop. */
  readonly drain: Effect.Effect<void>;
  /** Enqueue an event from a synchronous adapter. */
  readonly sendSync: (event: E) => void;
  /** Get current state */
  readonly getState: Effect.Effect<S>;
  /** SubscriptionRef for state observation (WatchState streaming) */
  readonly stateRef: SubscriptionRef.SubscriptionRef<S>;
  /** SubscriptionRef for the latest accepted transition. */
  readonly latestTransitionRef: SubscriptionRef.SubscriptionRef<TransitionInfo<S, E> | undefined>;
  /** Stop the runtime (interrupt event loop, clean up) */
  readonly stop: Effect.Effect<void>;
  /**
   * Start the runtime — fork event loop, background effects, spawn effects.
   * Idempotent: first caller runs initialization, subsequent callers await completion.
   * Events sent before start() are queued and processed when start() runs.
   */
  readonly start: Effect.Effect<void>;
  /** Fail pending requests for this runtime generation. */
  readonly settlePendingRequests: Effect.Effect<void>;
  /** Wait for all runtime generation resources to close and return cleanup outcome. */
  readonly awaitClosed: Effect.Effect<Exit.Exit<void, unknown>>;
  /**
   * Exit deferred — set exactly once with the exit reason when the runtime stops.
   * Final state, explicit stop, or defect for this runtime generation.
   */
  readonly exitDeferred: Deferred.Deferred<RuntimeExit<S>>;
}

// ============================================================================
// Lifecycle hooks — actor-specific concerns injected into the kernel
// ============================================================================

/** @internal */
export interface RuntimeLifecycleHooks<S, E> {
  /** Before processEventCore — actor emits @machine.event inspection */
  readonly onEvent?: (state: S, event: E) => Effect.Effect<void> | void;
  /** After SubscriptionRef.set on transition — actor notifies listeners and saves durability */
  readonly onStateChange?: (
    result: ProcessEventResult<S, E>,
    event: E,
  ) => Effect.Effect<void> | void;
  /** After reply settlement when transition occurred — actor publishes to transitionsPubSub */
  readonly onProcessed?: (result: ProcessEventResult<S, E>, event: E) => Effect.Effect<void> | void;
  /** When final state detected in event loop — actor emits @machine.stop */
  readonly onFinal?: (state: S) => Effect.Effect<void>;
  /** Before stop resource cleanup — actor emits @machine.stop. */
  readonly onShutdown?: () => Effect.Effect<void>;
}

// ============================================================================
// Runtime creation
// ============================================================================

/** @internal */
export interface RuntimeConfig<S, E> {
  readonly actorId: string;
  readonly generation?: number;
  readonly hooks?: ProcessEventHooks<S, E>;
  /** State and mailbox resources owned by the calling cell. */
  readonly cellResources: RuntimeCellResources<S, E>;
  /** Lifecycle callbacks for actor-specific concerns */
  readonly lifecycle?: RuntimeLifecycleHooks<S, E>;
  /** Called after self.spawn succeeds — actor tracks children */
  readonly onChildSpawned?: <ChildState extends { readonly _tag: string }, ChildEvent>(
    childId: string,
    child: ActorRef<ChildState, ChildEvent>,
  ) => Effect.Effect<void>;
  /** Skip registering stop as scope finalizer — actor manages its own lifecycle */
  readonly skipFinalizer?: boolean;
  /** Prefix for child actor IDs in self.spawn. Entity-machine uses `${actorId}/`. Default: no prefix. */
  readonly childIdPrefix?: string;
}

/** @internal */
export interface ProcessQueuedResult<S, E> {
  readonly shouldStop: boolean;
  readonly stateChanged: boolean;
  readonly result: ProcessEventResult<S, E>;
}

/**
 * Create a runtime for a machine. Returns a handle for sending events
 * and querying state. The runtime owns:
 * - Event loop fiber
 * - Postpone buffer
 * - Background effects (under actorScope)
 * - State scope (spawn effects)
 * - Final state detection
 * - Exit reason via exitDeferred
 *
 * Resources (stateRef, eventQueue, stoppedRef) are either cell-provided
 * or allocated fresh by the runtime.
 *
 * @internal
 */
const allocateRuntime = Effect.fnUntraced(function* <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- wide acceptance for Machine type params
  machine: Machine<S, E, R, any, any, any, any>,
  system: ActorSystemService,
  config: RuntimeConfig<S, E>,
) {
  const { actorId, hooks, lifecycle } = config;
  const generation = config.generation ?? 0;

  // Capture services at allocation so delayed start and stop retain them.
  const services = yield* Effect.context<R>();
  const errorReporters = yield* ErrorReporter.CurrentErrorReporters;
  const fork = Effect.runForkWith(services);

  const { stateRef, latestTransitionRef, stoppedRef, eventQueue, listeners } = config.cellResources;
  const pendingRequests = new Set<(error: ActorStoppedError) => Effect.Effect<void>>();

  const loopFiberRef: { current: Fiber.Fiber<void> | undefined } = { current: undefined };
  // A send of a state entry carries its `owner`; any other send has none.
  const sendSync = (event: E, owner?: Scope.Scope): void => {
    if (Ref.getUnsafe(stoppedRef)) return;
    Queue.offerUnsafe(eventQueue, { _tag: "send", event, owner });
    eventQueue.dispatcher.flush();
    loopFiberRef.current?.currentDispatcher?.flush();
  };

  // Exit deferred — set exactly once with the exit reason
  const exitDeferred = yield* Deferred.make<RuntimeExit<S>>();
  const closedDeferred = yield* Deferred.make<Exit.Exit<void, unknown>>();
  const closeStartedRef = yield* Ref.make(false);
  const shutdownReasonRef = yield* Ref.make<RuntimeExit<S> | undefined>(undefined);

  // Actor scope — owns background fibers for this generation
  const actorScope = yield* Scope.make();

  // Pending deferred reply — stored when handler returns Machine.deferReply()
  // Settled by self.reply() from spawn handler
  const deferredReplyRef: { current: DeferredReply | undefined } = {
    current: undefined,
  };

  // Self reference — sends go through the same queue
  const selfSend = Effect.fn("effect-machine.runtime.self.send")(function* (
    event: E,
    owner?: Scope.Scope,
  ) {
    const stopped = yield* Ref.get(stoppedRef);
    if (!stopped) {
      yield* Queue.offer(eventQueue, { _tag: "send", event, owner });
    }
  });
  const childPrefix = config.childIdPrefix ?? "";
  const defaultSpawn: MachineRef<E, S>["spawn"] = (childId, childMachine) =>
    system
      .spawn(`${childPrefix}${childId}`, childMachine)
      .pipe(Effect.provideService(ActorSystemTag, system));
  const onChildSpawned = config.onChildSpawned;
  let spawn: MachineRef<E, S>["spawn"] = defaultSpawn;
  if (onChildSpawned !== undefined) {
    spawn = (childId, childMachine) =>
      defaultSpawn(childId, childMachine).pipe(
        Effect.tap((child) => onChildSpawned(childId, child)),
      );
  }
  const self: MachineRef<E, S> = {
    state: stateRef,
    latestTransition: latestTransitionRef,
    send: (event) => selfSend(event),
    client: {
      send: (event) => sendSync(event),
      getSnapshot: () => SubscriptionRef.getUnsafe(stateRef),
      subscribe: (listener) => subscribeToState(stateRef, listeners, listener),
    },
    spawn,
    _forEntry: (owner) => ({
      ...self,
      send: (event) => selfSend(event, owner),
      client: { ...self.client, send: (event) => sendSync(event, owner) },
    }),
    reply: (value: unknown) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const pending = deferredReplyRef.current;
          if (pending === undefined) return false;
          deferredReplyRef.current = undefined;
          if (pending.schema === undefined) {
            return yield* Deferred.succeed(pending.deferred, value);
          }
          const decoded = yield* Effect.exit(
            restore(Schema.decodeUnknownEffect(pending.schema)(value).pipe(Effect.orDie)),
          );
          const settled = yield* Deferred.done(pending.deferred, decoded);
          if (Exit.isFailure(decoded)) return yield* Effect.failCause(decoded.cause);
          return settled;
        }),
      ),
  };

  // Shared mutable refs used by both start() and stop()
  /** Set the exit deferred exactly once. */
  const setExit = (exit: RuntimeExit<S>) =>
    Deferred.succeed(exitDeferred, exit).pipe(Effect.asVoid);

  /** Keep the first terminal reason. Cleanup must not replace an earlier defect. */
  const rememberShutdown = (reason: RuntimeExit<S>) =>
    Ref.modify(shutdownReasonRef, (current) => {
      if (current === undefined) return [reason, reason] as const;
      return [current, current] as const;
    });

  // State scope for spawn effects
  const stateScopeRef: { current: Scope.Closeable } = {
    current: yield* Scope.make(),
  };
  const drainQueue = Effect.gen(function* () {
    const remaining = yield* Queue.clear(eventQueue);
    const state = yield* SubscriptionRef.get(stateRef);
    for (const entry of remaining) {
      if (entry._tag === "sendWait") {
        yield* Deferred.succeed(entry.done, undefined);
      } else if (entry._tag === "ask") {
        yield* Deferred.fail(
          entry.reply,
          NoReplyError.make({ actorId, eventTag: entry.event._tag }),
        );
      } else if (entry._tag === "call") {
        yield* Deferred.succeed(entry.reply, {
          newState: state,
          previousState: state,
          transitioned: false,
          lifecycleRan: false,
          isFinal: machine._isFinal(state._tag),
          hasReply: false,
          deferReply: false,
          reply: undefined,
          postponed: false,
          transitions: [],
        });
      } else if (entry._tag === "drain") {
        yield* Deferred.succeed(entry.done, undefined);
      }
    }
  });
  const scopeExitFor = (reason: RuntimeExit<S>): Exit.Exit<unknown, unknown> => {
    if (reason._tag === "Defect") return Exit.failCause(reason.cause);
    return Exit.void;
  };
  /**
   * Close one generation exactly once. Every caller after the owner awaits the
   * same completed Exit. Scope.close marks a scope closed before finalizers
   * run, so calling it again cannot provide a completion barrier.
   */
  const closeGeneration = (reason: RuntimeExit<S>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const alreadyClosing = yield* Ref.getAndSet(closeStartedRef, true);
        if (alreadyClosing) {
          const closed = yield* restore(Deferred.await(closedDeferred));
          if (Exit.isFailure(closed)) {
            return yield* Effect.failCause(closed.cause).pipe(Effect.orDie);
          }
          return;
        }

        const selectedReason = yield* rememberShutdown(reason);
        const selectedExit = scopeExitFor(selectedReason);
        yield* Ref.set(stoppedRef, true);
        const cleanupCauses: Cause.Cause<unknown>[] = [];
        const observeCleanup = <A, ErrorType>(effect: Effect.Effect<A, ErrorType>) =>
          Effect.gen(function* () {
            const outcome = yield* Effect.exit(effect);
            if (Exit.isFailure(outcome)) cleanupCauses.push(outcome.cause);
          });
        if (lifecycle?.onShutdown !== undefined) {
          yield* observeCleanup(lifecycle.onShutdown());
        }
        yield* observeCleanup(settlePendingRequests(pendingRequests, actorId));
        yield* observeCleanup(drainQueue);
        yield* observeCleanup(Scope.close(stateScopeRef.current, Exit.void));
        yield* observeCleanup(Scope.close(actorScope, selectedExit));

        let cleanupCause: Cause.Cause<unknown> | undefined;
        for (const cause of cleanupCauses) {
          if (cleanupCause === undefined) {
            cleanupCause = cause;
          } else {
            cleanupCause = Cause.combine(cause)(cleanupCause);
          }
        }
        let closed: Exit.Exit<void, unknown>;
        if (cleanupCause === undefined) {
          closed = Exit.void;
        } else {
          closed = Exit.failCause(cleanupCause);
        }
        let finalExit = selectedReason;
        if (Exit.isFailure(closed)) {
          let cause = closed.cause;
          if (selectedReason._tag === "Defect") {
            cause = Cause.combine(closed.cause)(selectedReason.cause);
          }
          finalExit = RuntimeExit.Defect(cause, "cleanup");
        }
        // Report the complete generation failure before any waiter can observe the exit.
        if (finalExit._tag === "Defect") {
          yield* reportLifecycleFailure(finalExit.cause, {
            reporters: errorReporters,
            actorId,
            generation,
            phase: finalExit.phase,
          });
        }
        yield* setExit(finalExit);
        yield* Deferred.succeed(closedDeferred, closed);
        if (Exit.isFailure(closed)) {
          return yield* Effect.failCause(closed.cause).pipe(Effect.orDie);
        }
      }),
    );

  const initEvent = { _tag: INTERNAL_INIT_EVENT } as E;

  // Idempotent start gate — first caller runs initialization, subsequent callers await
  const startDeferred = yield* Deferred.make<void, unknown>();
  const startedRef = yield* Ref.make(false);

  const start = Effect.gen(function* () {
    // Idempotent: if already started, just await completion
    const alreadyStarted = yield* Ref.getAndSet(startedRef, true);
    if (alreadyStarted) {
      yield* Deferred.await(startDeferred);
      return;
    }

    // Initial eventless transitions settle before background and state spawn effects start.
    const initialSpawnDefectSignal = (cause: Cause.Cause<unknown>) => {
      const reason = RuntimeExit.Defect(cause, "initial-spawn");
      return rememberShutdown(reason).pipe(
        Effect.andThen(Ref.set(stoppedRef, true)),
        Effect.andThen(
          Effect.suspend(() => {
            const loopFiber = loopFiberRef.current;
            if (loopFiber !== undefined) return Fiber.interrupt(loopFiber);
            return Effect.void;
          }),
        ),
        Effect.asVoid,
      );
    };
    const initialState = yield* SubscriptionRef.get(stateRef);
    const initialProcessing = processEventCoreImmediate(
      machine,
      initialState,
      initEvent,
      stateScopeRef,
      { ...hooks, onSpawnDefect: initialSpawnDefectSignal },
    );
    let initialResult: ProcessEventResult<S, E>;
    if (isEffect(initialProcessing)) {
      initialResult = yield* initialProcessing.pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const reason = RuntimeExit.Defect(cause, "transition");
            yield* rememberShutdown(reason);
            yield* closeGeneration(reason);
            return yield* Effect.failCause(cause);
          }),
        ),
      );
    } else {
      initialResult = initialProcessing;
    }
    if (initialResult.transitioned) {
      yield* SubscriptionRef.set(stateRef, initialResult.newState);
      const latest = initialResult.transitions.at(-1);
      if (latest !== undefined) {
        yield* SubscriptionRef.set(latestTransitionRef, {
          fromState: latest.previousState,
          toState: latest.newState,
          event: latest.event,
        });
      }
      notifyStateListeners(listeners, initialResult.newState);
      if (lifecycle?.onStateChange !== undefined) {
        const stateChange = lifecycle.onStateChange(initialResult, initEvent);
        if (isEffect(stateChange)) yield* stateChange;
      }
      if (lifecycle?.onProcessed !== undefined) {
        const processed = lifecycle.onProcessed(initialResult, initEvent);
        if (isEffect(processed)) yield* processed;
      }
    }
    const stableInitialState = initialResult.newState;

    // Fork background effects under actorScope
    const backgroundFibers: Fiber.Fiber<void>[] = [];

    for (const bg of machine._backgroundEffectEntries()) {
      const fiber = yield* bg
        .handler({
          actorId,
          generation,
          state: stableInitialState,
          event: initEvent,
          self,
          system,
        })
        .pipe(
          Effect.provideService(Scope.Scope, actorScope),
          Effect.forkIn(actorScope, { startImmediately: true }),
        );
      backgroundFibers.push(fiber);
    }

    // Run initial spawn effects — catch defects, tag as initial-spawn, and propagate.
    // For unsupervised actors this fails createActor (correct: don't register dead actors).
    // For supervised actors (Step 3), the supervision loop will catch and restart.
    // Note: onSpawnDefect for initial spawn fibers that defect asynchronously (after forking).
    // If they defect later, this signals through exitDeferred and interrupts the loop.
    const enterInitialState = enterState(
      machine,
      stableInitialState,
      self,
      stateScopeRef.current,
      system,
      actorId,
      { ...hooks, onSpawnDefect: initialSpawnDefectSignal },
      generation,
    ).pipe(
      Effect.catchCause((cause) =>
        // Tag as initial-spawn defect, set exit, clean up, then propagate
        Effect.gen(function* () {
          const reason = RuntimeExit.Defect(cause, "initial-spawn");
          yield* rememberShutdown(reason);
          yield* closeGeneration(reason);
          return yield* Effect.failCause(cause);
        }),
      ),
    );

    // A final initial state owns no effects: clean up and signal done
    if (machine._isFinal(stableInitialState._tag)) {
      if (lifecycle?.onFinal !== undefined) yield* lifecycle.onFinal(stableInitialState);
      const reason = RuntimeExit.Final(stableInitialState);
      yield* rememberShutdown(reason);
      yield* closeGeneration(reason);
      yield* Deferred.succeed(startDeferred, undefined);
      return;
    }
    yield* enterInitialState;

    // Augment hooks with spawn defect signal — spawn fibers signal through this
    // instead of dying silently, so the runtime can set exitDeferred and terminate.
    const augmentedHooks: ProcessEventHooks<S, E> = {
      ...hooks,
      onSpawnDefect: (cause: Cause.Cause<unknown>) => {
        const reason = RuntimeExit.Defect(cause, "spawn");
        return rememberShutdown(reason).pipe(
          Effect.andThen(Ref.set(stoppedRef, true)),
          Effect.andThen(
            Effect.sync(() => {
              const loopFiber = loopFiberRef.current;
              if (loopFiber !== undefined) fork(Fiber.interrupt(loopFiber));
            }),
          ),
          Effect.asVoid,
        );
      },
    };

    // Start event loop — forked OUTSIDE actorScope (not a background fiber).
    // The generation owner fiber below observes its exit and closes actorScope.
    const loopFiber = yield* runtimeEventLoop(
      machine,
      stateRef,
      latestTransitionRef,
      eventQueue,
      pendingRequests,
      stoppedRef,
      listeners,
      self,
      stateScopeRef,
      actorId,
      generation,
      system,
      rememberShutdown,
      augmentedHooks,
      deferredReplyRef,
      lifecycle,
      fork,
    ).pipe(Effect.provide(services), Effect.forkDetach({ startImmediately: true }));
    loopFiberRef.current = loopFiber;

    // Background defect observer: Fiber.await each background fiber.
    // forkIn defects are silent (not propagated to scope), so we must explicitly watch them.
    // On defect: set exitDeferred with phase "background", then interrupt the event loop.
    // Interrupt-only exits are normal lifecycle (scope close on stop/final) — not defects.
    // Forked INTO actorScope — gets interrupted when actorScope closes (no leak).
    if (backgroundFibers.length > 0) {
      yield* Effect.raceAll(
        backgroundFibers.map((fiber) =>
          Fiber.await(fiber).pipe(
            Effect.flatMap((exit) => {
              if (exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)) {
                const reason = RuntimeExit.Defect(exit.cause, "background");
                return rememberShutdown(reason).pipe(
                  Effect.andThen(Ref.set(stoppedRef, true)),
                  Effect.andThen(Fiber.interrupt(loopFiber)),
                );
              }
              // Normal exit or clean interrupt — ignore, wait forever (scope close will interrupt)
              return Effect.never;
            }),
          ),
        ),
      ).pipe(Effect.forkIn(actorScope));
    }

    // Generation owner closes all scoped resources after the event loop exits.
    yield* Effect.forkDetach(
      Effect.gen(function* () {
        const loopExit = yield* Fiber.await(loopFiber);
        const remembered = yield* Ref.get(shutdownReasonRef);
        let reason: RuntimeExit<S>;
        if (remembered !== undefined) {
          reason = remembered;
        } else if (loopExit._tag === "Failure") {
          reason = RuntimeExit.Defect(loopExit.cause, "transition");
          yield* rememberShutdown(reason);
        } else {
          reason = RuntimeExit.Stopped;
          yield* rememberShutdown(reason);
        }
        yield* closeGeneration(reason);
      }),
    );

    yield* Deferred.succeed(startDeferred, undefined);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const reason = RuntimeExit.Defect(cause, "transition");
        yield* rememberShutdown(reason);
        const cleanup = yield* closeGeneration(reason).pipe(Effect.exit);
        yield* Deferred.failCause(startDeferred, cause);
        if (Exit.isFailure(cleanup)) {
          return yield* Effect.failCause(Cause.combine(cleanup.cause)(cause));
        }
        return yield* Effect.failCause(cause);
      }),
    ),
  );

  const stop = Effect.gen(function* () {
    const reason = RuntimeExit.Stopped;
    yield* rememberShutdown(reason);
    yield* Ref.set(stoppedRef, true);
    const loopFiber = loopFiberRef.current;
    if (loopFiber !== undefined) {
      yield* Fiber.interrupt(loopFiber);
    }
    yield* closeGeneration(reason);
  }).pipe(Effect.asVoid);

  // Register stop as scope finalizer so entity teardown cleans up fibers.
  // Skipped for actor.ts which manages its own stop lifecycle.
  if (config.skipFinalizer !== true) {
    yield* Effect.addFinalizer(() => stop);
  }

  return {
    ...makeHandle(
      actorId,
      stateRef,
      latestTransitionRef,
      stoppedRef,
      eventQueue,
      pendingRequests,
      exitDeferred,
      closedDeferred,
      sendSync,
    ),
    stop: stop.pipe(Effect.provide(services)),
    start: start.pipe(Effect.provide(services)),
  };
});

/** `allocateRuntime` with a span when somebody inspects the actor. @internal */
// @effect-diagnostics-next-line missingPipeableSignature:off -- Internal fixed-arity constructor.
export const createRuntime = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- wide acceptance for Machine type params
  machine: Machine<S, E, R, any, any, any, any>,
  system: ActorSystemService,
  config: RuntimeConfig<S, E>,
) => {
  const allocated = allocateRuntime(machine, system, config);
  if (config.hooks?.reports?.() === undefined) return allocated;
  return allocateTraced(allocated);
};

const allocateTraced = Effect.fn("effect-machine.runtime.create")(
  <A, R>(allocated: Effect.Effect<A, never, R>) => allocated,
);

/**
 * Build the runtime handle.
 * Shared between initial-final and normal paths.
 */
const makeHandle = <S extends { readonly _tag: string }, E extends { readonly _tag: string }>(
  actorId: string,
  stateRef: SubscriptionRef.SubscriptionRef<S>,
  latestTransitionRef: SubscriptionRef.SubscriptionRef<TransitionInfo<S, E> | undefined>,
  stoppedRef: Ref.Ref<boolean>,
  eventQueue: Queue.Queue<RuntimeQueuedEvent<S, E>>,
  pendingRequests: Set<(error: ActorStoppedError) => Effect.Effect<void>>,
  exitDeferred: Deferred.Deferred<RuntimeExit<S>>,
  closedDeferred: Deferred.Deferred<Exit.Exit<void, unknown>>,
  sendSync: (event: E) => void,
): RuntimeHandle<S, E> => {
  const track = <A, RequestError>(
    deferred: Deferred.Deferred<A, RequestError>,
    settle: (error: ActorStoppedError) => Effect.Effect<void>,
  ) => {
    pendingRequests.add(settle);
    return Deferred.await(deferred).pipe(
      Effect.ensuring(Effect.sync(() => pendingRequests.delete(settle))),
    );
  };

  const send = (event: E) =>
    Effect.sync(() => {
      // The queue has no limit, so an offer never waits.
      if (!Ref.getUnsafe(stoppedRef)) Queue.offerUnsafe(eventQueue, { _tag: "send", event });
    });

  return {
    send,
    sendWait: (event: E) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const stopped = yield* Ref.get(stoppedRef);
          if (!stopped) {
            const done = yield* Deferred.make<void, unknown>();
            const settle = (error: ActorStoppedError) =>
              Deferred.fail(done, error).pipe(Effect.asVoid);
            const wait = track(done, settle);
            const stoppedAfterTrack = yield* Ref.get(stoppedRef);
            if (stoppedAfterTrack) {
              yield* settle(ActorStoppedError.make({ actorId }));
            } else {
              yield* Queue.offer(eventQueue, { _tag: "sendWait", event, done });
            }
            yield* restore(wait);
          }
        }),
      ),
    call: (event: E) =>
      Effect.uninterruptibleMask((restore) => {
        if (Ref.getUnsafe(stoppedRef)) return Effect.fail(ActorStoppedError.make({ actorId }));
        const reply = Deferred.makeUnsafe<ProcessEventResult<S, E>, ActorStoppedError>();
        const settle = (error: ActorStoppedError) =>
          Deferred.fail(reply, error).pipe(Effect.asVoid);
        const wait = track(reply, settle);
        Queue.offerUnsafe(eventQueue, { _tag: "call", event, reply });
        return restore(wait);
      }),
    ask: (event: E) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const stopped = yield* Ref.get(stoppedRef);
          if (stopped) {
            return yield* ActorStoppedError.make({ actorId });
          }
          const reply = yield* Deferred.make<unknown, NoReplyError | ActorStoppedError>();
          const settle = (error: ActorStoppedError) =>
            Deferred.fail(reply, error).pipe(Effect.asVoid);
          const wait = track(reply, settle);
          const stoppedAfterTrack = yield* Ref.get(stoppedRef);
          if (stoppedAfterTrack) {
            yield* settle(ActorStoppedError.make({ actorId }));
          } else {
            yield* Queue.offer(eventQueue, { _tag: "ask", event, reply });
          }
          return yield* restore(wait);
        }),
      ),
    drain: Effect.gen(function* () {
      const stopped = yield* Ref.get(stoppedRef);
      if (stopped) return;
      const done = yield* Deferred.make<void>();
      yield* Queue.offer(eventQueue, { _tag: "drain", done });
      yield* Deferred.await(done);
    }).pipe(Effect.asVoid),
    sendSync,
    getState: SubscriptionRef.get(stateRef),
    stateRef,
    latestTransitionRef,
    stop: Effect.void,
    start: Effect.void,
    settlePendingRequests: settlePendingRequests(pendingRequests, actorId),
    exitDeferred,
    awaitClosed: Deferred.await(closedDeferred),
  };
};

const settlePendingRequests = (
  pendingRequests: Set<(error: ActorStoppedError) => Effect.Effect<void>>,
  actorId: string,
) =>
  Effect.gen(function* () {
    const error = ActorStoppedError.make({ actorId });
    for (const settle of pendingRequests) yield* settle(error);
    pendingRequests.clear();
  });

// ============================================================================
// Event loop
// ============================================================================

const runtimeEventLoop = Effect.fn("effect-machine.runtime.eventLoop")(function* <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- wide acceptance
  machine: Machine<S, E, R, any, any, any, any>,
  stateRef: SubscriptionRef.SubscriptionRef<S>,
  latestTransitionRef: SubscriptionRef.SubscriptionRef<TransitionInfo<S, E> | undefined>,
  eventQueue: Queue.Queue<RuntimeQueuedEvent<S, E>>,
  pendingRequests: Set<(error: ActorStoppedError) => Effect.Effect<void>>,
  stoppedRef: Ref.Ref<boolean>,
  listeners: Set<(state: S) => void>,
  self: MachineRef<E, S>,
  stateScopeRef: { current: Scope.Closeable },
  actorId: string,
  generation: number,
  system: ActorSystemService,
  rememberShutdown: (reason: RuntimeExit<S>) => Effect.Effect<RuntimeExit<S>>,
  hooks?: ProcessEventHooks<S, E>,
  deferredReplyRef?: { current: DeferredReply | undefined },
  lifecycle?: RuntimeLifecycleHooks<S, E>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fork?: (effect: Effect.Effect<any>) => Fiber.Fiber<any>,
) {
  // Fire-and-forget fork with captured services
  const forkEffect = fork ?? Effect.runFork;

  // Event-bearing queue variants (excludes drain sentinel)
  type EventQueued = Exclude<RuntimeQueuedEvent<S, E>, { readonly _tag: "drain" }>;

  /** An owned event whose state entry has ended. Only `send` entries carry an owner. */
  const isStale = (queued: EventQueued): boolean =>
    queued._tag === "send" && queued.owner !== undefined && queued.owner !== stateScopeRef.current;

  interface Processed {
    readonly shouldStop: boolean;
    readonly stateChanged: boolean;
    readonly result: ProcessEventResult<S, E>;
  }

  // Plain functions up to the first real work: an Effect per event costs more than most handlers.
  const processQueued = (
    currentState: S,
    queued: EventQueued,
  ): Processed | Effect.Effect<Processed, never, R> => {
    const event = queued.event;

    // An event that an ended state entry sent: drop it before any hook sees it. The
    // entry queued it before its fibers were interrupted, or a host callback kept its client.
    if (isStale(queued)) {
      const dropped: ProcessEventResult<S, E> = {
        newState: currentState,
        previousState: currentState,
        transitioned: false,
        lifecycleRan: false,
        isFinal: false,
        hasReply: false,
        deferReply: false,
        reply: undefined,
        postponed: false,
        transitions: [],
      };
      return { shouldStop: false, stateChanged: false, result: dropped };
    }

    if (queued._tag === "ask" && deferredReplyRef !== undefined) {
      deferredReplyRef.current = {
        deferred: queued.reply,
        schema: machine._replySchema(event._tag),
      };
    }

    // Lifecycle: onEvent (actor emits @machine.event)
    const observed = lifecycle?.onEvent?.(currentState, event);
    if (!isEffect(observed)) return runQueued(currentState, queued);
    return Effect.flatMap(observed, () => toEffect(runQueued(currentState, queued)));
  };

  const runQueued = (
    currentState: S,
    queued: EventQueued,
  ): Processed | Effect.Effect<Processed, never, R> => {
    // Process event through core
    const processing = processEventCoreImmediate(
      machine,
      currentState,
      queued.event,
      stateScopeRef,
      hooks,
    );
    if (isEffect(processing)) {
      return Effect.flatMap(processing, (result) => toEffect(applyResult(queued, result)));
    }
    return applyResult(queued, processing);
  };

  const writeResult = (result: ProcessEventResult<S, E>): Effect.Effect<void> => {
    writeRef(stateRef, result.newState);
    const latest = result.transitions.at(-1);
    if (latest === undefined) return Effect.void;
    return SubscriptionRef.set(latestTransitionRef, {
      fromState: latest.previousState,
      toState: latest.newState,
      event: latest.event,
    });
  };

  /** Asked after the write: a reader of the state can attach an inspector there. */
  const hasEntry = (result: ProcessEventResult<S, E>): boolean =>
    result.lifecycleRan && hasEntryWork(machine, result.newState, hooks);

  // Apart from `applyResult`: with both in one function, `send` costs 1 to 2% more.
  const applyCall = (
    queued: Extract<EventQueued, { readonly _tag: "call" }>,
    result: ProcessEventResult<S, E>,
  ): Processed | Effect.Effect<Processed, never, R> => {
    const processed = { shouldStop: false, stateChanged: result.lifecycleRan, result };
    if (!result.transitioned) {
      Deferred.doneUnsafe(queued.reply, Exit.succeed(result));
      return processed;
    }
    return Effect.flatMap(writeResult(result), () => {
      if (hasEntry(result)) return settleWritten(queued, result);
      notifyStateListeners(listeners, result.newState);
      const saved = lifecycle?.onStateChange?.(result, queued.event) ?? Effect.void;
      return Effect.flatMap(saved, () => {
        Deferred.doneUnsafe(queued.reply, Exit.succeed(result));
        return Effect.as(lifecycle?.onProcessed?.(result, queued.event) ?? Effect.void, processed);
      });
    });
  };

  const applyResult = (
    queued: EventQueued,
    result: ProcessEventResult<S, E>,
  ): Processed | Effect.Effect<Processed, never, R> => {
    if (queued._tag === "call" && !result.isFinal) return applyCall(queued, result);
    if (queued._tag !== "send" || result.isFinal) return settleQueued(queued, result);
    const processed = { shouldStop: false, stateChanged: result.lifecycleRan, result };
    if (!result.transitioned) return processed;
    return Effect.flatMap(writeResult(result), () => {
      if (hasEntry(result)) return settleWritten(queued, result);
      notifyStateListeners(listeners, result.newState);
      const saved = lifecycle?.onStateChange?.(result, queued.event);
      if (isEffect(saved)) {
        return Effect.flatMap(saved, () =>
          Effect.as(lifecycle?.onProcessed?.(result, queued.event) ?? Effect.void, processed),
        );
      }
      const published = lifecycle?.onProcessed?.(result, queued.event);
      if (isEffect(published)) return Effect.as(published, processed);
      return Effect.succeed(processed);
    });
  };

  const settleQueued = (
    queued: EventQueued,
    result: ProcessEventResult<S, E>,
  ): Effect.Effect<Processed, never, R> => {
    if (!result.transitioned) return settleWritten(queued, result);
    return Effect.flatMap(writeResult(result), () => settleWritten(queued, result));
  };

  /** Enter the written state, tell the readers, and answer the request. */
  const settleWritten = Effect.fnUntraced(function* (
    queued: EventQueued,
    result: ProcessEventResult<S, E>,
  ) {
    const event = queued.event;

    if (result.transitioned) {
      // A final state owns no effects: the loop stops after this event.
      if (!result.isFinal && hasEntry(result)) {
        yield* enterState(
          machine,
          result.newState,
          self,
          stateScopeRef.current,
          system,
          actorId,
          hooks,
          generation,
        );
      }
      notifyStateListeners(listeners, result.newState);
    }

    // Lifecycle: onStateChange (actor notifies listeners and saves durability)
    if (lifecycle?.onStateChange !== undefined && result.transitioned) {
      const stateChange = lifecycle.onStateChange(result, event);
      if (isEffect(stateChange)) yield* stateChange;
    }

    // Settle reply/done Deferreds
    switch (queued._tag) {
      case "call":
        yield* Deferred.succeed(queued.reply, result);
        break;
      case "sendWait":
        yield* Deferred.succeed(queued.done, undefined);
        break;
      case "ask":
        if (result.hasReply) {
          if (deferredReplyRef?.current?.deferred === queued.reply) {
            deferredReplyRef.current = undefined;
          }
          const replySchema = machine._replySchema(event._tag);
          if (replySchema !== undefined) {
            const decoded = yield* Schema.decodeUnknownEffect(replySchema)(result.reply).pipe(
              Effect.catch((decodeError) =>
                Effect.gen(function* () {
                  yield* Deferred.die(queued.reply, decodeError);
                  return yield* Effect.die(decodeError);
                }),
              ),
            );
            yield* Deferred.succeed(queued.reply, decoded);
          } else {
            yield* Deferred.succeed(queued.reply, result.reply);
          }
        } else if (!result.deferReply) {
          if (deferredReplyRef?.current?.deferred === queued.reply) {
            deferredReplyRef.current = undefined;
          }
          yield* Deferred.fail(queued.reply, NoReplyError.make({ actorId, eventTag: event._tag }));
        }
        break;
    }

    // Lifecycle: onProcessed (actor publishes to transitionsPubSub)
    if (lifecycle?.onProcessed !== undefined && result.transitioned) {
      const processed = lifecycle.onProcessed(result, event);
      if (isEffect(processed)) yield* processed;
    }

    const shouldStop = result.isFinal && result.lifecycleRan;

    // Lifecycle: onFinal (actor emits @machine.stop)
    if (shouldStop && lifecycle?.onFinal !== undefined) {
      yield* lifecycle.onFinal(result.newState);
    }

    return {
      shouldStop,
      stateChanged: result.lifecycleRan,
      result,
    };
  });

  const initialState = yield* SubscriptionRef.get(stateRef);
  let currentState = initialState;
  const makePostponeAdvancement = () => {
    const postponeQueued = Effect.fn("effect-machine.runtime.postponeQueued")(function* (
      state: S,
      queued: EventQueued,
    ) {
      const event = queued.event;
      const postponedResult: ProcessEventResult<S, E> = {
        newState: state,
        previousState: state,
        transitioned: false,
        lifecycleRan: false,
        isFinal: false,
        hasReply: false,
        deferReply: false,
        reply: undefined,
        postponed: true,
        transitions: [],
      };

      let input: EventQueued = queued;
      if (queued._tag === "call") {
        yield* Deferred.succeed(queued.reply, postponedResult);
        input = { _tag: "send", event };
      } else if (queued._tag === "sendWait") {
        yield* Deferred.succeed(queued.done, undefined);
        input = { _tag: "send", event };
      }

      return {
        input,
        value: { shouldStop: false, stateChanged: false, result: postponedResult },
      };
    });

    return makeEventAdvancement({
      initial: initialState,
      isFinal: (state: S) => machine._isFinal(state._tag),
      // A stale owned event is never postponed: process drops it.
      shouldPostpone: (state: S, queued: EventQueued) =>
        !isStale(queued) && shouldPostpone(machine, state._tag, queued.event._tag),
      postpone: postponeQueued,
      process: (state: S, queued: EventQueued, _draining: boolean) =>
        toEffect(processQueued(state, queued)).pipe(
          Effect.map((processed) => ({
            state: processed.result.newState,
            transitioned: processed.result.transitioned,
            stateChanged: processed.stateChanged,
            shouldStop: processed.shouldStop,
            value: processed,
          })),
        ),
      discard: (queued: EventQueued) => {
        if (queued._tag === "ask") {
          return Deferred.fail(
            queued.reply,
            NoReplyError.make({ actorId, eventTag: queued.event._tag }),
          ).pipe(Effect.asVoid);
        }
        return Effect.void;
      },
    });
  };
  let advancement: ReturnType<typeof makePostponeAdvancement> | undefined;
  if (machine._hasPostponeRules()) {
    advancement = makePostponeAdvancement();
  }

  // Shutdown helper — settles postponed, drains queue, closes scopes
  const shutdown = (exitReason: RuntimeExit<S>) =>
    Effect.gen(function* () {
      yield* rememberShutdown(exitReason);
      if (advancement !== undefined) yield* advancement.close();
      // Drain remaining events non-blocking
      const remaining = yield* Queue.clear(eventQueue);
      for (const entry of remaining) {
        if (entry._tag === "sendWait") {
          forkEffect(Deferred.succeed(entry.done, undefined));
        } else if (entry._tag === "ask") {
          forkEffect(
            Deferred.fail(entry.reply, NoReplyError.make({ actorId, eventTag: entry.event._tag })),
          );
        } else if (entry._tag === "call") {
          // Settle with a stopped result
          const state = yield* SubscriptionRef.get(stateRef);
          forkEffect(
            Deferred.succeed(entry.reply, {
              newState: state,
              previousState: state,
              transitioned: false,
              lifecycleRan: false,
              isFinal: machine._isFinal(state._tag),
              hasReply: false,
              deferReply: false,
              reply: undefined,
              postponed: false,
              transitions: [],
            }),
          );
        }
      }
      yield* Ref.set(stoppedRef, true);
    });

  /** The event in process. A defect settles its request. */
  let inProcess: EventQueued | undefined;
  const stopOnDefect = (cause: Cause.Cause<never>) => {
    const queued = inProcess;
    if (queued === undefined) return Effect.failCause(cause);
    // On defect: settle the current event's Deferred, run shutdown cleanup, then die
    if (queued._tag === "sendWait") {
      forkEffect(Deferred.failCause(queued.done, cause));
    } else if (queued._tag === "ask") {
      forkEffect(Deferred.die(queued.reply, cause));
    } else if (queued._tag === "call") {
      forkEffect(Deferred.failCause(queued.reply, cause));
    }
    const phase: DefectPhase = "transition";
    return shutdown(RuntimeExit.Defect(cause, phase)).pipe(Effect.andThen(Effect.failCause(cause)));
  };

  const loop = Effect.gen(function* () {
    while (true) {
      const queued = yield* Queue.take(eventQueue);

      // Drain: graceful shutdown — process remaining queue then stop
      if (queued._tag === "drain") {
        yield* shutdown(RuntimeExit.Stopped);
        yield* Deferred.succeed(queued.done, undefined);
        return;
      }

      // queued is narrowed: drain is handled above, so it is always an event-bearing variant here
      const eventQueued = queued;
      inProcess = queued;

      let stopped: boolean;
      if (advancement === undefined) {
        const processing = processQueued(currentState, eventQueued);
        let processed: Processed;
        if (isEffect(processing)) processed = yield* processing;
        else processed = processing;
        currentState = processed.result.newState;
        stopped = processed.shouldStop;
      } else {
        const advanced = yield* advancement.advance(eventQueued);
        stopped = advanced.stopped;
      }

      inProcess = undefined;

      if (stopped) {
        const finalState = yield* SubscriptionRef.get(stateRef);
        yield* shutdown(RuntimeExit.Final(finalState));
        return;
      }
    }
  });
  yield* Effect.catchCause(loop, stopOnDefect);
});
