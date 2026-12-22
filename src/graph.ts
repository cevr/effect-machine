/**
 * A machine as data: `Machine.graph` reads the registrations, `Machine.explore` walks the states.
 *
 * @module
 */
import { Effect, MutableHashMap, Option } from "effect";

import type {
  InvokeOutcomeDefinition,
  Machine,
  MachineDefinition,
  ReplayOptions,
  StateEffectDefinition,
} from "./machine.js";
import { definition } from "./machine.js";
import { initialStep, initialStepSync, step, stepSync } from "./step.js";
import type { InitialStep, Step } from "./step.js";

interface Tagged {
  readonly _tag: string;
}

/** One way out of a state, or an update inside it. A handler computes its target at run time. */
export interface GraphEdge<StateTag extends string, EventTag extends string> {
  readonly from: StateTag;
  /** `undefined` for an eventless transition and for the result of an `.invoke`. */
  readonly event: EventTag | undefined;
  /** The `.invoke` whose result takes this edge. */
  readonly outcome?: InvokeOutcomeDefinition;
  readonly guarded: boolean;
  readonly reenter: boolean;
  /** The edge comes from `.onAny` or `.whenAny`. */
  readonly wildcard: boolean;
}

/** One state of the graph. */
export interface GraphState<StateTag extends string, EventTag extends string> {
  readonly tag: StateTag;
  readonly final: boolean;
  /** The events with a handler in this state, wildcards included, in schema order. */
  readonly handles: ReadonlyArray<EventTag>;
  readonly postpones: ReadonlyArray<EventTag>;
  readonly effects: ReadonlyArray<StateEffectDefinition>;
}

/** The registrations of a machine as states and edges, from `Machine.graph`. */
export interface MachineGraph<StateTag extends string, EventTag extends string> {
  /** `undefined` when the machine makes its initial state from an input. */
  readonly initial: StateTag | undefined;
  readonly states: ReadonlyArray<GraphState<StateTag, EventTag>>;
  readonly events: ReadonlyArray<EventTag>;
  readonly edges: ReadonlyArray<GraphEdge<StateTag, EventTag>>;
}

/**
 * The states of a machine, the events that each state handles, and an edge for each handler, in
 * the order that the actor tries them. It runs no code of the machine, so an edge has no target.
 * `Machine.explore` finds the targets.
 */
export const graph = <S extends Tagged, E extends Tagged>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accept every machine, as Machine.definition does
  machine: Machine<S, E, any, any, any, any, any>,
): MachineGraph<S["_tag"], E["_tag"]> => {
  const registered: MachineDefinition<S["_tag"], E["_tag"]> = definition(machine);
  const edges = registered.states.flatMap((state) => {
    // The actor stops in a final state, so a wildcard never runs there.
    if (state.final) return [];
    const own = state.transitions.map((transition) => ({ transition, wildcard: false }));
    const any = registered.anyState.map((transition) => ({ transition, wildcard: true }));
    return [
      ...state.immediate.map(({ guarded }) => ({
        from: state.tag,
        event: undefined,
        guarded,
        reenter: false,
        wildcard: false,
      })),
      ...(state.outcomes ?? []).map((outcome) => ({
        from: state.tag,
        event: undefined,
        outcome,
        guarded: false,
        reenter: false,
        wildcard: false,
      })),
      ...[...own, ...any].map(({ transition, wildcard }) => ({
        from: state.tag,
        event: transition.event,
        guarded: transition.guarded,
        reenter: transition.reenter,
        wildcard,
      })),
    ];
  });
  return {
    initial: machine.initial?._tag,
    states: registered.states.map((state) => ({
      tag: state.tag,
      final: state.final,
      handles: registered.events.filter((event) =>
        edges.some((edge) => edge.from === state.tag && edge.event === event),
      ),
      postpones: state.postponed,
      effects: state.effects,
    })),
    events: registered.events,
    edges,
  };
};

/** The defects that `Machine.audit` can see in the registrations. */
export interface MachineAudit<StateTag extends string, EventTag extends string> {
  /** The events with no handler in any state. An event that only some states ignore is not here. */
  readonly unhandledEvents: ReadonlyArray<EventTag>;
  /** The states that are not final and have no handler and no eventless transition. */
  readonly stuckStates: ReadonlyArray<StateTag>;
}

/**
 * Find dead events and trap states in the registrations. It runs no code of the machine, so one
 * test can check every machine of an app.
 *
 * A handler that always returns to its own state counts as a way out here, because its target is
 * not known. `Machine.explore` finds that state too.
 *
 * @example
 * ```ts
 * expect(Machine.audit(machine)).toEqual({ unhandledEvents: [], stuckStates: [] });
 * ```
 */
export const audit = <S extends Tagged, E extends Tagged>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accept every machine, as Machine.definition does
  machine: Machine<S, E, any, any, any, any, any>,
): MachineAudit<S["_tag"], E["_tag"]> => {
  const { edges, events, states } = graph(machine);
  const handled = new Set(edges.map((edge) => edge.event));
  const left = new Set(edges.map((edge) => edge.from));
  return {
    unhandledEvents: events.filter((event) => !handled.has(event)),
    stuckStates: states.filter(({ final, tag }) => !final && !left.has(tag)).map(({ tag }) => tag),
  };
};

/** The events to try, and the limits of the walk. */
export type ExploreOptions<S, E, Input> = ReplayOptions<S, Input> & {
  /**
   * The events to offer: one list for all states, or a list for each state. The walk runs no
   * effects, so include the events that tasks, timeouts and spawns send.
   */
  readonly events: ReadonlyArray<E> | ((state: S) => ReadonlyArray<E>);
  /** Stop after this number of states. Default: 1,000. */
  readonly maxStates?: number;
  /**
   * What makes two states the same. Default: the whole value, compared by structure. Leave out
   * a field that grows without limit.
   */
  readonly key?: (state: S) => unknown;
};

/** A reached state, and a shortest list of events that leads to it. */
export interface ExploredState<S, E> {
  readonly state: S;
  readonly path: ReadonlyArray<E>;
}

/** A transition that the walk took. */
export interface ExploredEdge<S, E> {
  readonly from: S;
  readonly event: E;
  readonly to: S;
}

/** The states and transitions that `Machine.explore` found. */
export interface Exploration<S extends Tagged, E extends Tagged> {
  /**
   * `complete`: every state that the offered events can reach is here. `bounded`: the walk
   * stopped at `maxStates`, so an item in the lists below can be wrong.
   */
  readonly status: "complete" | "bounded";
  /** Nearest first. */
  readonly states: ReadonlyArray<ExploredState<S, E>>;
  readonly edges: ReadonlyArray<ExploredEdge<S, E>>;
  /** The states of the schema that the walk did not reach. */
  readonly unreachable: ReadonlyArray<S["_tag"]>;
  /** The offered events that no reached state took. */
  readonly deadEvents: ReadonlyArray<E["_tag"]>;
  /** The events of the schema that `events` never gave. */
  readonly notOffered: ReadonlyArray<E["_tag"]>;
  /** The reached states that are not final and that no offered event leaves. */
  readonly stuck: ReadonlyArray<ExploredState<S, E>>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ExploreMachine<S, E, R, Input> = Machine<S, E, R, any, any, Input, any>;

/** Breadth first, so the first path to a state is a shortest one. */
const walk = <S extends Tagged, E extends Tagged, R, Input, R2>(
  machine: ExploreMachine<S, E, R, Input>,
  options: ExploreOptions<S, E, Input>,
  first: Effect.Effect<InitialStep<S, E>, never, R2>,
  take: (state: S, event: E) => Effect.Effect<Step<S, E>, never, R2>,
): Effect.Effect<Exploration<S, E>, never, R2> =>
  Effect.gen(function* () {
    const { events, key = (state: S): unknown => state, maxStates = 1000 } = options;
    const eventsOf = (state: S): ReadonlyArray<E> => {
      // eslint-disable-next-line effect/noRuntimeTypeof -- the option is a list or a function
      if (typeof events === "function") return events(state);
      return events;
    };
    const nodes = MutableHashMap.empty<unknown, S>();
    const states: Array<ExploredState<S, E>> = [];
    const edges: Array<ExploredEdge<S, E>> = [];
    const stuck: Array<ExploredState<S, E>> = [];
    const reached = new Set<string>();
    const offered = new Set<string>();
    const taken = new Set<string>();
    let status: "complete" | "bounded" = "complete";

    /** The state that stands for `state` in the result. `undefined` when the limit is reached. */
    const visit = (state: S, path: ReadonlyArray<E>): S | undefined => {
      const known = MutableHashMap.get(nodes, key(state));
      if (Option.isSome(known)) return known.value;
      if (states.length >= maxStates) {
        status = "bounded";
        return undefined;
      }
      MutableHashMap.set(nodes, key(state), state);
      states.push({ state, path });
      reached.add(state._tag);
      return state;
    };
    /** An eventless transition can pass a state that is never stable. It is reached too. */
    const pass = (transitions: InitialStep<S, E>["transitions"]): void => {
      for (const { previousState, newState } of transitions) {
        reached.add(previousState._tag);
        reached.add(newState._tag);
      }
    };

    const start = yield* first;
    pass(start.transitions);
    visit(start.state, []);
    // `states` grows during the loop: it is the queue of the walk.
    for (const node of states) {
      if (machine._isFinal(node.state._tag)) continue;
      let leaves = false;
      for (const event of eventsOf(node.state)) {
        offered.add(event._tag);
        const next = yield* take(node.state, event);
        if (next.outcome !== "transitioned") continue;
        taken.add(event._tag);
        pass(next.transitions);
        const to = visit(next.state, [...node.path, event]);
        if (to !== node.state) leaves = true;
        if (to !== undefined) edges.push({ from: node.state, event, to });
      }
      if (!leaves) stuck.push(node);
    }

    return {
      status,
      states,
      edges,
      unreachable: Object.keys(machine.stateSchema.variants).filter((tag) => !reached.has(tag)),
      deadEvents: Object.keys(machine.eventSchema.variants).filter(
        (tag) => offered.has(tag) && !taken.has(tag),
      ),
      notOffered: Object.keys(machine.eventSchema.variants).filter((tag) => !offered.has(tag)),
      stuck,
    };
  });

// @effect-diagnostics missingPipeableSignature:off -- the machine is the subject, and options depend on its input
/**
 * Walk every state that the offered events can reach, with `Machine.step`. It runs the guards and
 * the handlers, and no effects of the states.
 *
 * Use it to check a property in every state of a small machine, and to find a state that nothing
 * reaches, an event that nothing takes, or a state that nothing leaves. An event that a state
 * postpones makes no edge there; the walk offers it in the next states.
 *
 * @example
 * ```ts
 * const found = yield* Machine.explore(machine, { events: [Event.Start, Event.Loaded] });
 * for (const { state, path } of found.states) expect(isSafe(state), path.join()).toBe(true);
 * expect(found.unreachable).toEqual([]);
 * ```
 */
export const explore = <S extends Tagged, E extends Tagged, R, Input>(
  machine: ExploreMachine<S, E, R, Input>,
  options: ExploreOptions<S, E, Input>,
): Effect.Effect<Exploration<S, E>, never, R> =>
  walk<S, E, R, Input, R>(
    machine,
    options,
    initialStep<S, E, R, Input>(machine, options),
    (state, event) => step(machine, state, event),
  );

/** `Machine.explore` as a plain function. It throws as `Machine.stepSync` does. */
export const exploreSync = <S extends Tagged, E extends Tagged, R, Input>(
  machine: ExploreMachine<S, E, R, Input>,
  options: ExploreOptions<S, E, Input>,
): Exploration<S, E> =>
  Effect.runSync(
    walk<S, E, R, Input, never>(
      machine,
      options,
      Effect.sync(() => initialStepSync<S, E, R, Input>(machine, options)),
      (state, event) => Effect.sync(() => stepSync(machine, state, event)),
    ),
  );
// @effect-diagnostics missingPipeableSignature:on
