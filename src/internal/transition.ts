/**
 * Transition execution and indexing.
 *
 * Combines:
 * - The step: one event in one state, shared by the actor and every offline helper
 * - Event processing core: a step with the state scope and the inspection hooks of an actor
 * - O(1) indexed lookup by state/event tag
 *
 * @internal
 */
import { Cause, Effect, Exit, Scope } from "effect";

import { UnhandledEventError } from "../errors.js";
import type { Machine, MachineRef, HandlerContext, UnhandledPolicy } from "../machine.js";
import type { ActorSystemService } from "../actor.js";
import type { SpawnEffect, Transition } from "./machine-definition.js";
import {
  isEffect,
  isReplyResult,
  isDeferReplyResult,
  INTERNAL_ENTER_EVENT,
  INTERNAL_INIT_EVENT,
} from "./utils.js";
import type { ReplyResult, DeferReplyResult } from "./utils.js";

interface ExecutedStep<S, E> {
  readonly previousState: S;
  readonly newState: S;
  readonly event: E;
  readonly transition: Transition<S, E, never>;
}

interface ExecutedTransition<S, E = unknown> {
  readonly newState: S;
  readonly transitioned: boolean;
  readonly reenter: boolean;
  readonly hasReply: boolean;
  readonly deferReply: boolean;
  readonly reply: unknown;
  readonly transition?: Transition<S, E, never>;
  readonly steps: ReadonlyArray<ExecutedStep<S, E>>;
}

const completeTransition = <S, E>(
  currentState: S,
  event: E,
  transition: Transition<S, E, never>,
  resolved: S | ReplyResult<S, unknown> | DeferReplyResult<S>,
): ExecutedTransition<S, E> => {
  if (isReplyResult(resolved)) {
    return {
      newState: resolved.state,
      transitioned: true,
      reenter: transition.reenter === true,
      hasReply: true,
      deferReply: false,
      reply: resolved.reply,
      transition,
      steps: [{ previousState: currentState, newState: resolved.state, event, transition }],
    };
  }

  if (isDeferReplyResult(resolved)) {
    return {
      newState: resolved.state,
      transitioned: true,
      reenter: transition.reenter === true,
      hasReply: false,
      deferReply: true,
      reply: undefined,
      transition,
      steps: [{ previousState: currentState, newState: resolved.state, event, transition }],
    };
  }

  return {
    newState: resolved,
    transitioned: true,
    reenter: transition.reenter === true,
    hasReply: false,
    deferReply: false,
    reply: undefined,
    transition,
    steps: [{ previousState: currentState, newState: resolved, event, transition }],
  };
};

const noTransition = <S, E>(currentState: S): ExecutedTransition<S, E> => ({
  newState: currentState,
  transitioned: false,
  reenter: false,
  hasReply: false,
  deferReply: false,
  reply: undefined,
  transition: undefined,
  steps: [],
});

type HandlerResult<S> = S | ReplyResult<S, unknown> | DeferReplyResult<S>;

/** A throwing handler becomes a defect Effect. */
const runHandler = <S, E>(
  currentState: S,
  event: E,
  transition: Transition<S, E, never>,
): ExecutedTransition<S, E> | Effect.Effect<ExecutedTransition<S, E>> => {
  let raw: ReturnType<typeof transition.handler>;
  try {
    raw = transition.handler({ state: currentState, event });
  } catch (defect) {
    return Effect.die(defect);
  }
  if (!isEffect(raw)) return completeTransition(currentState, event, transition, raw);
  // SAFETY: The transition type fixes the state and error domains.
  return completeLater(currentState, event, transition, raw as Effect.Effect<HandlerResult<S>>);
};

const completeLater = <S, E>(
  currentState: S,
  event: E,
  transition: Transition<S, E, never>,
  raw: Effect.Effect<HandlerResult<S>>,
): Effect.Effect<ExecutedTransition<S, E>> =>
  Effect.map(raw, (value) => completeTransition(currentState, event, transition, value));

const runInspectedHandler = <S, E>(
  currentState: S,
  event: E,
  transition: Transition<S, E, never>,
  onOperation: EventReports<S, E>["onOperation"],
): Effect.Effect<ExecutedTransition<S, E>> =>
  onOperation({
    operation: transition.handler.name || "<inline>",
    state: currentState,
    event,
  }).pipe(
    Effect.andThen(Effect.suspend(() => toEffect(runHandler(currentState, event, transition)))),
  );

/**
 * Take the first candidate that applies, without an Effect boundary for a synchronous handler.
 *
 * @internal
 */
const executeTransitionCandidatesImmediate = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
>(
  currentState: S,
  event: E,
  candidates: ReadonlyArray<Transition<S, E, never>>,
  hooks?: ProcessEventHooks<S, E>,
): ExecutedTransition<S, E> | Effect.Effect<ExecutedTransition<S, E>> => {
  const first = candidates[0];
  if (first === undefined) return noTransition(currentState);
  // Most handlers have no guard, so this path makes no closure and no list of evaluations.
  if (first.guard !== undefined) return executeGuarded(currentState, event, candidates, hooks);
  const reports = hooks?.reports?.();
  if (reports === undefined) return runHandler(currentState, event, first);
  return runInspectedHandler(currentState, event, first, reports.onOperation);
};

const executeGuarded = <S extends { readonly _tag: string }, E extends { readonly _tag: string }>(
  currentState: S,
  event: E,
  candidates: ReadonlyArray<Transition<S, E, never>>,
  hooks: ProcessEventHooks<S, E> | undefined,
): ExecutedTransition<S, E> | Effect.Effect<ExecutedTransition<S, E>> => {
  let resolution: TransitionResolution<S, E> | Effect.Effect<TransitionResolution<S, E>>;
  try {
    resolution = evaluateTransitions(candidates, currentState, event);
  } catch (defect) {
    return Effect.die(defect);
  }
  const execute = (
    transition: Transition<S, E, never> | undefined,
  ): ExecutedTransition<S, E> | Effect.Effect<ExecutedTransition<S, E>> => {
    if (transition === undefined) return noTransition(currentState);
    const reports = hooks?.reports?.();
    if (reports === undefined) return runHandler(currentState, event, transition);
    return runInspectedHandler(currentState, event, transition, reports.onOperation);
  };
  const executeResolved = (
    resolved: TransitionResolution<S, E>,
  ): ExecutedTransition<S, E> | Effect.Effect<ExecutedTransition<S, E>> => {
    const reports = hooks?.reports?.();
    if (reports === undefined) return execute(resolved.transition);
    return Effect.forEach(resolved.evaluations, reports.onGuard, { discard: true }).pipe(
      Effect.andThen(Effect.suspend(() => toEffect(execute(resolved.transition)))),
    );
  };

  if (!isEffect(resolution)) return executeResolved(resolution);
  return Effect.flatMap(resolution, (resolved) => toEffect(executeResolved(resolved)));
};

// ============================================================================
// Event Processing Core (shared by actor and entity-machine)
// ============================================================================

/** What an inspector reads of an event in process. */
export interface EventReports<S, E> {
  /** Called after each guard candidate is evaluated. */
  readonly onGuard: (evaluation: GuardEvaluation<S, E>) => Effect.Effect<void>;
  /** Called before an accepted transition handler runs. */
  readonly onOperation: (operation: TransitionOperation<S, E>) => Effect.Effect<void>;
  /** Called before running spawn effects */
  readonly onSpawnEffect: (state: S) => Effect.Effect<void>;
  /** Called after transition completes */
  readonly onTransition: (from: S, to: S, event: E) => Effect.Effect<void>;
  /** Called when no handler took the event */
  readonly onUnhandled: (unhandled: UnhandledEventInfo<S, E>) => Effect.Effect<void>;
}

/**
 * Optional hooks for event processing inspection/tracing.
 */
export interface ProcessEventHooks<S, E> {
  /**
   * The reports to send now, or undefined when nobody reads them. Ask again for each report: an
   * inspector can join while a guard or a handler of the event runs.
   */
  readonly reports?: () => EventReports<S, E> | undefined;
  /** Called when a transition handler or spawn effect fails with a defect */
  readonly onError?: (info: ProcessEventError<S, E>) => Effect.Effect<void>;
  /** Called when a forked spawn fiber defects — signals the runtime to set exitDeferred */
  readonly onSpawnDefect?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
}

export interface GuardEvaluation<S, E> {
  readonly guard: string;
  readonly state: S;
  readonly event: E;
  readonly result: boolean;
}

export interface UnhandledEventInfo<S, E> {
  readonly state: S;
  readonly event: E;
  /** `rejected`: the state has handlers for the event, but no guard passed. */
  readonly reason: "no-handler" | "rejected";
}

export interface TransitionOperation<S, E> {
  readonly operation: string;
  readonly state: S;
  readonly event: E;
}

/**
 * Error info for inspection hooks.
 */
export interface ProcessEventError<S, E> {
  readonly phase: "transition" | "spawn";
  readonly state: S;
  readonly event: E;
  readonly cause: Cause.Cause<unknown>;
}

/**
 * Result of processing an event through the machine.
 */
export interface ProcessEventResult<S, E = unknown> {
  /** New state after processing */
  readonly newState: S;
  /** Previous state before processing */
  readonly previousState: S;
  /** Whether a transition occurred */
  readonly transitioned: boolean;
  /** Whether lifecycle effects ran (state change or reenter) */
  readonly lifecycleRan: boolean;
  /** Whether new state is final */
  readonly isFinal: boolean;
  /** Whether the handler provided a reply (structural, not value-based) */
  readonly hasReply: boolean;
  /** Whether the handler deferred the reply to a spawn handler (Machine.deferReply) */
  readonly deferReply: boolean;
  /** Domain reply value from handler (used by ask). Only meaningful when hasReply is true. */
  readonly reply?: unknown;
  /** Whether the event was postponed (buffered for retry after next state change) */
  readonly postponed: boolean;
  /** Each accepted edge in the stable macrostep. */
  readonly transitions: ReadonlyArray<{
    readonly previousState: S;
    readonly newState: S;
    readonly event: E;
  }>;
}

/**
 * Check if an event should be postponed in the current state.
 * @internal
 */
export const shouldPostpone = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  stateTag: string,
  eventTag: string,
): boolean => machine._shouldPostpone(stateTag, eventTag);

const toEffect = <A>(value: A | Effect.Effect<A>): Effect.Effect<A> => {
  if (isEffect(value)) return value;
  return Effect.succeed(value);
};

/** A guard or a handler that threw. It stays an Exit, so that a synchronous caller can tell. @internal */
export const isDefect = <A>(step: Effect.Effect<A>): step is Exit.Exit<never> =>
  Exit.isExit(step) && Exit.isFailure(step);

/** Join the steps so far with an eventless transition. The reply stays that of the event. */
const joinTransitions = <S extends { readonly _tag: string }, E>(
  done: ExecutedTransition<S, E>,
  next: ExecutedTransition<S, E>,
): ExecutedTransition<S, E> => ({
  ...done,
  transitioned: true,
  newState: next.newState,
  reenter: done.reenter || next.reenter || next.newState._tag !== done.newState._tag,
  steps: [...done.steps, ...next.steps],
});

/** `settle` after an eventless transition that is an Effect. */
const settleAfter = <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  previousState: S,
  event: E,
  hooks: ProcessEventHooks<S, E> | undefined,
  done: ExecutedTransition<S, E>,
  next: Effect.Effect<ExecutedTransition<S, E>>,
  depth: number,
): Effect.Effect<ProcessEventResult<S, E>> =>
  Effect.flatMap(next, (result) => {
    if (!result.transitioned) return Effect.succeed(completeStep(machine, previousState, done));
    const joined = joinTransitions(done, result);
    return toEffect(settle(machine, previousState, event, hooks, joined, depth));
  });

/**
 * Take the eventless transitions until the state is stable. Every event of an actor passes here
 * and through the functions below, so they make no closure when nothing is an Effect.
 */
const settle = <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  previousState: S,
  event: E,
  hooks: ProcessEventHooks<S, E> | undefined,
  first: ExecutedTransition<S, E>,
  passed: number,
): ProcessEventResult<S, E> | Effect.Effect<ProcessEventResult<S, E>> => {
  let done = first;
  for (let depth = passed; ; depth++) {
    const candidates = machine._findImmediateTransitions(done.newState._tag);
    if (candidates.length === 0) break;
    if (depth >= 100) {
      return Effect.die(
        new Error("Immediate transition limit exceeded. Check for an eventless loop."),
      );
    }
    const next = executeTransitionCandidatesImmediate(done.newState, event, candidates, hooks);
    if (isEffect(next)) {
      if (isDefect(next)) return next;
      return settleAfter(machine, previousState, event, hooks, done, next, depth + 1);
    }
    if (!next.transitioned) break;
    done = joinTransitions(done, next);
  }
  return completeStep(machine, previousState, done);
};

const completeStep = <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  previousState: S,
  done: ExecutedTransition<S, E>,
): ProcessEventResult<S, E> => {
  const { newState, transitioned } = done;
  return {
    newState,
    previousState,
    transitioned,
    lifecycleRan: transitioned && (done.reenter || newState._tag !== previousState._tag),
    isFinal: transitioned && machine._isFinal(newState._tag),
    hasReply: done.hasReply,
    deferReply: done.deferReply,
    reply: done.reply,
    postponed: false,
    transitions: done.steps,
  };
};

/**
 * One event in one state: the transition, then the eventless transitions until the state is
 * stable. This is the only transition function. The live actor, `simulate`, `replay`, the test
 * harness and `Machine.step` all call it. It starts no fibers and reads no clock.
 *
 * The result is a value when no guard or handler returned an Effect. A handler that throws
 * gives a defect `Exit`.
 *
 * @internal
 */
export const stepImmediate = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  previousState: S,
  event: E,
  hooks?: ProcessEventHooks<S, E>,
): ProcessEventResult<S, E> | Effect.Effect<ProcessEventResult<S, E>> => {
  const first = executeTransitionCandidatesImmediate(
    previousState,
    event,
    machine._findTransitions(previousState._tag, event._tag),
    hooks,
  );
  if (!isEffect(first)) return settle(machine, previousState, event, hooks, first, 0);
  if (isDefect(first)) return first;
  return settleFirst(machine, previousState, event, hooks, first);
};

/** `settle` after a transition that is an Effect. */
const settleFirst = <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  previousState: S,
  event: E,
  hooks: ProcessEventHooks<S, E> | undefined,
  first: Effect.Effect<ExecutedTransition<S, E>>,
): Effect.Effect<ProcessEventResult<S, E>> =>
  Effect.flatMap(first, (result) =>
    toEffect(settle(machine, previousState, event, hooks, result, 0)),
  );

/** `stepImmediate` as an Effect. @internal */
export const stepEffect = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  state: S,
  event: E,
): Effect.Effect<ProcessEventResult<S, E>> =>
  Effect.suspend(() => toEffect(stepImmediate(machine, state, event)));

/**
 * The effects that an entered state starts. A final state owns none: the machine stops there.
 *
 * @internal
 */
export const entryEffects = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  state: S,
): ReadonlyArray<SpawnEffect<S, E, R>> => {
  if (machine._isFinal(state._tag)) return [];
  return machine._findSpawnEffects(state._tag);
};

/** Report an event that no handler took, then apply the policy of the machine. */
const applyUnhandled = Effect.fn("effect-machine.unhandled")(function* <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
>(
  policy: UnhandledPolicy,
  unhandled: UnhandledEventInfo<S, E>,
  hooks: ProcessEventHooks<S, E> | undefined,
) {
  const { event, reason, state } = unhandled;
  const reports = hooks?.reports?.();
  if (reports !== undefined) yield* reports.onUnhandled(unhandled);
  if (reason === "rejected" || policy === "ignore") return;
  const tags = { state: state._tag, event: event._tag };
  if (policy === "warn") {
    yield* Effect.logWarning("The state has no handler for the event").pipe(
      Effect.annotateLogs(tags),
    );
    return;
  }
  const cause = Cause.die(UnhandledEventError.make(tags));
  if (hooks?.onError !== undefined) {
    yield* hooks.onError({ phase: "transition", state, event, cause });
  }
  return yield* Effect.failCause(cause);
});

/** The report of an event that no handler took, or undefined when nobody asks for it. */
const reportUnhandled = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  state: S,
  event: E,
  hooks: ProcessEventHooks<S, E> | undefined,
): Effect.Effect<void> | undefined => {
  const policy = machine._onUnhandled;
  if (policy === "ignore" && hooks?.reports?.() === undefined) return undefined;
  // The start of an actor takes an internal event to run the eventless transitions.
  if (event._tag === INTERNAL_INIT_EVENT) return undefined;
  let reason: UnhandledEventInfo<S, E>["reason"] = "rejected";
  if (machine._findTransitions(state._tag, event._tag).length === 0) reason = "no-handler";
  return applyUnhandled(policy, { state, event, reason }, hooks);
};

/**
 * Step a live actor: take the step, replace the state scope when the step entered a state, and
 * report to the hooks. The caller starts the effects of the new state.
 *
 * @internal
 */
export const processEventCoreImmediate = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  currentState: S,
  event: E,
  stateScopeRef: { current: Scope.Closeable },
  hooks?: ProcessEventHooks<S, E>,
): ProcessEventResult<S, E> | Effect.Effect<ProcessEventResult<S, E>> => {
  const step = stepImmediate(machine, currentState, event, hooks);
  if (isEffect(step)) return finishLater(machine, step, currentState, event, stateScopeRef, hooks);
  return finishStep(machine, step, event, stateScopeRef, hooks);
};

const finishStep = <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  step: ProcessEventResult<S, E>,
  event: E,
  stateScopeRef: { current: Scope.Closeable },
  hooks: ProcessEventHooks<S, E> | undefined,
): ProcessEventResult<S, E> | Effect.Effect<ProcessEventResult<S, E>> => {
  if (!step.transitioned) {
    const report = reportUnhandled(machine, step.previousState, event, hooks);
    if (report === undefined) return step;
    return Effect.as(report, step);
  }
  // An update inside one state that nobody observes needs nothing more.
  if (!step.lifecycleRan && hooks?.reports?.() === undefined) return step;
  return applyStep(step, stateScopeRef, hooks);
};

const applyStep = Effect.fnUntraced(function* <S, E>(
  step: ProcessEventResult<S, E>,
  stateScopeRef: { current: Scope.Closeable },
  hooks: ProcessEventHooks<S, E> | undefined,
) {
  if (step.lifecycleRan) {
    // Close the old state scope (interrupts spawn fibers), then make a new one.
    yield* Scope.close(stateScopeRef.current, Exit.void);
    stateScopeRef.current = Scope.makeUnsafe();
  }
  const reports = hooks?.reports?.();
  if (reports !== undefined) {
    yield* Effect.forEach(
      step.transitions,
      (transition) =>
        reports.onTransition(transition.previousState, transition.newState, transition.event),
      { discard: true },
    );
  }
  return step;
});

const finishLater = <S extends { readonly _tag: string }, E extends { readonly _tag: string }, R>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  step: Effect.Effect<ProcessEventResult<S, E>>,
  currentState: S,
  event: E,
  stateScopeRef: { current: Scope.Closeable },
  hooks: ProcessEventHooks<S, E> | undefined,
): Effect.Effect<ProcessEventResult<S, E>> =>
  step.pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const onError = hooks?.onError;
      if (onError === undefined) return Effect.failCause(cause).pipe(Effect.orDie);
      return onError({ phase: "transition", state: currentState, event, cause }).pipe(
        Effect.andThen(Effect.failCause(cause).pipe(Effect.orDie)),
      );
    }),
    Effect.flatMap((result) => toEffect(finishStep(machine, result, event, stateScopeRef, hooks))),
  );

/**
 * Run spawn effects for a state (forked into state scope, auto-cancelled on state exit).
 *
 * @internal
 */
export const runSpawnEffects = Effect.fn("effect-machine.runSpawnEffects")(function* <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  state: S,
  event: E,
  self: MachineRef<E, S>,
  stateScope: Scope.Closeable,
  system: ActorSystemService,
  actorId: string,
  onError?: (info: ProcessEventError<S, E>) => Effect.Effect<void>,
  onSpawnDefect?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>,
  generation = 0,
) {
  const spawnEffects = entryEffects(machine, state);
  if (spawnEffects.length === 0) return;
  // What these effects send belongs to this entry of the state.
  const entrySelf = self._forEntry?.(stateScope) ?? self;
  const reportError = onError;
  const defectSignal = onSpawnDefect;

  for (const spawnEffect of spawnEffects) {
    // Fork the spawn effect into the state scope - interrupted when scope closes
    const effect = spawnEffect
      .handler({
        actorId,
        generation,
        state,
        event,
        self: entrySelf,
        system,
      })
      .pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          let report: Effect.Effect<void> = Effect.void;
          if (reportError !== undefined) {
            report = reportError({ phase: "spawn", state, event, cause });
          }
          // Signal spawn defect to runtime (if provided) so it can set exitDeferred
          let signal: Effect.Effect<void> = Effect.void;
          if (defectSignal !== undefined) {
            signal = defectSignal(cause);
          }
          return report.pipe(
            Effect.andThen(signal),
            Effect.andThen(Effect.failCause(cause).pipe(Effect.orDie)),
          );
        }),
      );

    const fiber = yield* Effect.forkScoped(effect, { startImmediately: true }).pipe(
      Effect.provideService(Scope.Scope, stateScope),
    );
    const exit = fiber.pollUnsafe();
    if (exit?._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)) {
      return yield* Effect.failCause(exit.cause);
    }
  }
});

/** Whether an entry of this state has anything to do: effects to start or a report to send. @internal */
export const hasEntryWork = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  state: S,
  hooks: ProcessEventHooks<S, E> | undefined,
): boolean => entryEffects(machine, state).length > 0 || hooks?.reports?.() !== undefined;

/** @internal */
export const enterState = Effect.fn("effect-machine.enterState")(function* <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  machine: Machine<S, E, R, any, any, any, any>,
  state: S,
  self: MachineRef<E, S>,
  stateScope: Scope.Closeable,
  system: ActorSystemService,
  actorId: string,
  hooks?: ProcessEventHooks<S, E>,
  generation = 0,
) {
  const reports = hooks?.reports?.();
  if (reports !== undefined) yield* reports.onSpawnEffect(state);
  yield* runSpawnEffects(
    machine,
    state,
    { _tag: INTERNAL_ENTER_EVENT } as E,
    self,
    stateScope,
    system,
    actorId,
    hooks?.onError,
    hooks?.onSpawnDefect,
    generation,
  );
});

/**
 * Resolve which transition should fire for a given state and event.
 * Uses indexed O(1) lookup. First matching transition wins.
 */
export const resolveTransition = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Schema fields need wide acceptance
  machine: Machine<S, E, R, any, any, any, any>,
  currentState: S,
  event: E,
): Transition<S, E, never> | undefined => {
  const resolution = evaluateTransitions(
    machine._findTransitions(currentState._tag, event._tag),
    currentState,
    event,
  );
  if (isEffect(resolution)) {
    return Effect.runSync(
      Effect.die(
        "Effect guards require actor.can(event). actor.client.canSync(event) is synchronous.",
      ),
    );
  }
  return resolution.transition;
};

/** Resolve a transition with pure or Effect guards. */
export const resolveTransitionEffect = <
  S extends { readonly _tag: string },
  E extends { readonly _tag: string },
  R,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Schema fields need wide acceptance
  machine: Machine<S, E, R, any, any, any, any>,
  currentState: S,
  event: E,
): Effect.Effect<Transition<S, E, never> | undefined> => {
  const resolution = evaluateTransitions(
    machine._findTransitions(currentState._tag, event._tag),
    currentState,
    event,
  );
  if (isEffect(resolution)) return resolution.pipe(Effect.map((value) => value.transition));
  return Effect.succeed(resolution.transition);
};

interface TransitionResolution<S, E> {
  readonly transition: Transition<S, E, never> | undefined;
  readonly evaluations: ReadonlyArray<GuardEvaluation<S, E>>;
}

const evaluateTransitions = <S, E>(
  candidates: ReadonlyArray<Transition<S, E, never>>,
  currentState: S,
  event: E,
): TransitionResolution<S, E> | Effect.Effect<TransitionResolution<S, E>> => {
  const ctx: HandlerContext<S, E> = { state: currentState, event };
  const loop = (
    index: number,
    evaluations: ReadonlyArray<GuardEvaluation<S, E>>,
  ): TransitionResolution<S, E> | Effect.Effect<TransitionResolution<S, E>> => {
    const candidate = candidates[index];
    if (candidate === undefined) return { transition: undefined, evaluations };
    if (candidate.guard === undefined) return { transition: candidate, evaluations };

    const guardName = candidate.guard.name || "<inline>";
    const result = candidate.guard(ctx);
    const continueWith = (
      passed: boolean,
    ): TransitionResolution<S, E> | Effect.Effect<TransitionResolution<S, E>> => {
      const nextEvaluations = [
        ...evaluations,
        {
          guard: guardName,
          state: currentState,
          event,
          result: passed,
        },
      ];
      if (passed) return { transition: candidate, evaluations: nextEvaluations };
      return loop(index + 1, nextEvaluations);
    };

    if (!isEffect(result)) return continueWith(result);
    return result.pipe(
      Effect.flatMap((passed) => {
        const next = continueWith(passed);
        if (isEffect(next)) return next;
        return Effect.succeed(next);
      }),
    );
  };

  return loop(0, []);
};
