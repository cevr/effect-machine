import { Cause, Clock, Context, Effect } from "effect";

import type { InspectionEvent, InspectorService } from "../inspection.js";
import type { EventReports, ProcessEventHooks } from "./transition.js";

type Tagged = { readonly _tag: string };

const inspectorActivity = new WeakMap<object, () => boolean>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Actor state and event types are restored at the owning machine boundary.
export class ActorInspection extends Context.Service<ActorInspection, InspectorService<any, any>>()(
  "effect-machine/internal/inspection/ActorInspection",
) {}

/** Run one inspector without letting its failure affect the machine. */
export const runInspector = Effect.fn("effect-machine.runInspector")(function* <S, E>(
  inspector: InspectorService<S, E>,
  event: InspectionEvent<S, E>,
) {
  const result = yield* Effect.try(() => inspector.onInspect(event)).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (Effect.isEffect(result)) {
    yield* result.pipe(Effect.ignoreCause);
  }
});

/** Run inspectors in order and isolate each failure. */
export const runInspectors = Effect.fn("effect-machine.runInspectors")(function* <S, E>(
  inspectors: Iterable<InspectorService<S, E>>,
  event: InspectionEvent<S, E>,
) {
  for (const inspector of inspectors) {
    yield* runInspector(inspector, event);
  }
});

/** Build the actor-owned dispatcher for local and system inspection. */
// @effect-diagnostics missingPipeableSignature:off -- Internal fixed-arity constructor.
export const makeInspectionDispatcher = <S extends Tagged, E extends Tagged>(
  localInspector: InspectorService<S, E> | undefined,
  systemInspectors: ReadonlySet<InspectorService<Tagged, Tagged>>,
): InspectorService<S, E> => {
  const inspector: InspectorService<S, E> = {
    onInspect: (event) =>
      Effect.gen(function* () {
        if (localInspector !== undefined) {
          yield* runInspector(localInspector, event);
        }
        for (const systemInspector of systemInspectors) {
          yield* runInspector(systemInspector, event);
        }
      }),
  };
  inspectorActivity.set(inspector, () => localInspector !== undefined || systemInspectors.size > 0);
  return inspector;
};

/**
 * Emit an inspection event with timestamp from Clock.
 * @internal
 */
export const emitWithTimestamp = <S, E>(
  inspector: InspectorService<S, E> | undefined,
  makeEvent: (timestamp: number) => InspectionEvent<S, E>,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    // Checked before the traced function: a span for each event that nobody reads is costly.
    if (inspector === undefined || !isActive(inspector)) return Effect.void;
    return emitActive(inspector, makeEvent);
  });

/** Whether anybody reads the events of this inspector now. */
export const isActive = <S, E>(inspector: InspectorService<S, E>): boolean =>
  inspectorActivity.get(inspector)?.() !== false;

const emitActive = Effect.fn("effect-machine.emitWithTimestamp")(function* <S, E>(
  inspector: InspectorService<S, E>,
  makeEvent: (timestamp: number) => InspectionEvent<S, E>,
) {
  const timestamp = yield* Clock.currentTimeMillis;
  const event = makeEvent(timestamp);
  yield* runInspector(inspector, event);
});

/** Adapt the Inspector service to the transition kernel. */
// @effect-diagnostics missingPipeableSignature:off -- Internal fixed-arity adapter.
export const makeInspectionHooks = <S, E>(
  actorId: string,
  inspector: InspectorService<S, E>,
  getGeneration: () => number = () => 0,
): ProcessEventHooks<S, E> => {
  const reports: EventReports<S, E> = {
    onGuard: (evaluation) =>
      emitWithTimestamp(inspector, (timestamp) => ({
        type: "@machine.guard",
        actorId,
        generation: getGeneration(),
        state: evaluation.state,
        event: evaluation.event,
        guard: evaluation.guard,
        result: evaluation.result,
        timestamp,
      })),
    onUnhandled: (unhandled) =>
      emitWithTimestamp(inspector, (timestamp) => ({
        type: "@machine.unhandled",
        actorId,
        generation: getGeneration(),
        state: unhandled.state,
        event: unhandled.event,
        reason: unhandled.reason,
        timestamp,
      })),
    onOperation: (operation) =>
      emitWithTimestamp(inspector, (timestamp) => ({
        type: "@machine.operation",
        actorId,
        generation: getGeneration(),
        operation: operation.operation,
        state: operation.state,
        event: operation.event,
        timestamp,
      })),
    onSpawnEffect: (state) =>
      emitWithTimestamp(inspector, (timestamp) => ({
        type: "@machine.effect",
        actorId,
        generation: getGeneration(),
        effectType: "spawn",
        state,
        timestamp,
      })),
    onTransition: (from, to, event) =>
      emitWithTimestamp(inspector, (timestamp) => ({
        type: "@machine.transition",
        actorId,
        generation: getGeneration(),
        fromState: from,
        toState: to,
        event,
        timestamp,
      })),
  };
  return {
    reports: () => {
      if (isActive(inspector)) return reports;
      return undefined;
    },
    onError: (info) =>
      emitWithTimestamp(inspector, (timestamp) => ({
        type: "@machine.error",
        actorId,
        generation: getGeneration(),
        phase: info.phase,
        state: info.state,
        event: info.event,
        error: Cause.pretty(info.cause),
        timestamp,
      })),
  };
};
