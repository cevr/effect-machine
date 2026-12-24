/**
 * Effect Atom integration for actors.
 *
 * The adapter keeps the actor as the state owner. Atom registries observe the
 * actor's SubscriptionRef and write events through its synchronous boundary.
 */
import { dual, memoize } from "effect/Function";
import { Effect, Equal, Hash, Match } from "effect";
import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type {
  ActorLifecycle,
  ActorRef,
  ActorSystemKey,
  ActorSystemService,
  TransitionInfo,
} from "./actor.js";

/**
 * A writable Atom projection of an actor.
 *
 * The Atom value is the current actor state. Atom writes send actor events.
 */
export type ActorAtom<State, Event> = Atom.Writable<State, Event>;

/** A reactive ActorSystem lookup for one typed actor identity. */
export type ActorLookupAtom<State extends { readonly _tag: string }, Event, Output> = Atom.Atom<
  AsyncResult.AsyncResult<Option.Option<ActorRef<State, Event, Output>>, Cause.NoSuchElementError>
>;

/** A Suspense-ready actor acquisition that follows later actor generations. */
export type ActorAcquireAtom<State extends { readonly _tag: string }, Event, Output> = Atom.Atom<
  AsyncResult.AsyncResult<ActorRef<State, Event, Output>, Cause.NoSuchElementError>
>;

/**
 * The Atom nodes one actor shares across every caller. Each source node holds one actor
 * subscription; the public atoms read the sources, so an `Atom.withLabel` copy adds none.
 *
 * @internal
 */
export interface ActorAtoms<State extends { readonly _tag: string }, Event, Output> {
  readonly state: Atom.Atom<State>;
  readonly make: ActorAtom<State, Event>;
  readonly lifecycle: Atom.Atom<ActorLifecycle<State, Output>>;
  readonly latestTransition: Atom.Atom<TransitionInfo<State, Event> | undefined>;
  readonly can: (key: CanKey<Event>) => CanAtom;
  readonly canSync: (key: CanKey<Event>) => Atom.Atom<boolean>;
  readonly field: (name: keyof State) => ActorAtom<State[keyof State], Event>;
}

/** When `can` and `canSync` answer again, apart from a new state or lifecycle. */
export interface CanOptions {
  /** An atom that the guard reads too, such as a permission outside the actor. */
  readonly refresh?: Atom.Atom<unknown> | undefined;
  /** The owner of the answer. After its abort the answer is `false` and a guard that runs is interrupted. */
  readonly signal?: AbortSignal | undefined;
}

/** Events are equal by value, so an event made in a render finds the atom of the last render. */
class CanKey<Event> implements Equal.Equal {
  constructor(
    readonly event: Event,
    readonly refresh: Atom.Atom<unknown> | undefined,
    readonly signal: AbortSignal | undefined,
  ) {}
  [Hash.symbol](): number {
    return Hash.hash(this.event);
  }
  [Equal.symbol](that: Equal.Equal): boolean {
    return (
      that instanceof CanKey &&
      Object.is(this.refresh, that.refresh) &&
      Object.is(this.signal, that.signal) &&
      Equal.equals(this.event, that.event)
    );
  }
}

// By reference: `Atom.family` compares by structure, and all signals have the same structure.
const notAborted = memoize((signal: AbortSignal) =>
  Atom.readable((get) => {
    const onAbort = () => get.setSelf(false);
    signal.addEventListener("abort", onAbort, { once: true });
    get.addFinalizer(() => signal.removeEventListener("abort", onAbort));
    return !signal.aborted;
  }),
);

const buildActorAtoms = <State extends { readonly _tag: string }, Event, Output>(
  actor: ActorRef<State, Event, Output>,
): ActorAtoms<State, Event, Output> => {
  const state = Atom.readable((get) => {
    get.addFinalizer(actor.subscribe((next) => get.setSelf(next)));
    return actor.client.getSnapshot();
  });
  const lifecycle = Atom.subscriptionRef(actor.lifecycle);
  const latestTransition = Atom.subscriptionRef(actor.latestTransition);
  const make: ActorAtom<State, Event> = Atom.writable(
    (get) => get(state),
    (_ctx, event) => actor.client.send(event),
  );
  /** Reads what the answer depends on. `false` when the owner of the answer is gone. */
  const watch = (get: Atom.AtomContext, { refresh, signal }: CanKey<Event>): boolean => {
    if (signal !== undefined && !get(notAborted(signal))) return false;
    get(state);
    get(lifecycle);
    if (refresh !== undefined) get(refresh);
    return true;
  };
  return {
    state,
    make,
    can: Atom.family((key) =>
      Atom.make((get) => {
        if (!watch(get, key)) return Effect.succeed(false);
        return actor.can(key.event);
      }).pipe(
        Atom.withEquality<AsyncResult.AsyncResult<boolean>>(
          (value, next) =>
            AsyncResult.isSuccess(value) &&
            AsyncResult.isSuccess(next) &&
            Object.is(value.value, next.value),
        ),
      ),
    ),
    canSync: Atom.family((key) =>
      Atom.make((get) => watch(get, key) && actor.client.canSync(key.event)),
    ),
    field: Atom.family((name) => select(make, (value) => value[name])),
    lifecycle: Atom.readable((get) => get(lifecycle)),
    latestTransition: Atom.readable((get) => get(latestTransition)),
  };
};

const actorAtoms = <State extends { readonly _tag: string }, Event, Output>(
  actor: ActorRef<State, Event, Output>,
): ActorAtoms<State, Event, Output> => {
  const slot = actor.atoms;
  // An ActorRef built outside this package has no slot.
  if (slot === undefined) return buildActorAtoms(actor);
  return (slot.current ??= buildActorAtoms(actor));
};

/** Observe the current ActorRef for one ActorSystem key. */
export const fromSystem: {
  <State extends { readonly _tag: string }, Event, Output>(
    key: ActorSystemKey<State, Event, Output>,
  ): (system: ActorSystemService) => ActorLookupAtom<State, Event, Output>;
  <State extends { readonly _tag: string }, Event, Output>(
    system: ActorSystemService,
    key: ActorSystemKey<State, Event, Output>,
  ): ActorLookupAtom<State, Event, Output>;
} = dual(
  2,
  <State extends { readonly _tag: string }, Event, Output>(
    system: ActorSystemService,
    key: ActorSystemKey<State, Event, Output>,
  ): ActorLookupAtom<State, Event, Output> =>
    Atom.make(system.watch(key), { initialValue: Option.none() }),
);

/** Suspend while an ActorSystem key is absent and follow later generations. */
export const acquire: {
  <State extends { readonly _tag: string }, Event, Output>(
    key: ActorSystemKey<State, Event, Output>,
  ): (system: ActorSystemService) => ActorAcquireAtom<State, Event, Output>;
  <State extends { readonly _tag: string }, Event, Output>(
    system: ActorSystemService,
    key: ActorSystemKey<State, Event, Output>,
  ): ActorAcquireAtom<State, Event, Output>;
} = dual(
  2,
  <State extends { readonly _tag: string }, Event, Output>(
    system: ActorSystemService,
    key: ActorSystemKey<State, Event, Output>,
  ): ActorAcquireAtom<State, Event, Output> =>
    Atom.map(fromSystem(system, key), (result) =>
      Match.value(result).pipe(
        Match.tagsExhaustive({
          Initial: (initial) =>
            AsyncResult.initial<ActorRef<State, Event, Output>, Cause.NoSuchElementError>(
              initial.waiting,
            ),
          Failure: (failure) =>
            AsyncResult.failure<ActorRef<State, Event, Output>, Cause.NoSuchElementError>(
              failure.cause,
              { waiting: failure.waiting },
            ),
          Success: (success) =>
            Option.match(success.value, {
              onNone: () =>
                AsyncResult.initial<ActorRef<State, Event, Output>, Cause.NoSuchElementError>(true),
              onSome: (actor) => AsyncResult.success(actor, success),
            }),
        }),
      ),
    ),
);

/**
 * Make a writable Atom from an actor.
 *
 * The actor stays the single state owner. The Atom follows recovery,
 * supervision restarts, and normal transitions through the actor's
 * SubscriptionRef. For an actor that effect-machine spawns, every call for
 * one actor returns the same Atom.
 */
export const make = <State extends { readonly _tag: string }, Event, Output>(
  actor: ActorRef<State, Event, Output>,
): ActorAtom<State, Event> => actorAtoms(actor).make;

/**
 * Select part of an actor state.
 *
 * The selected Atom stays writable. Writes still send events to the actor.
 * The equality function controls when Atom subscribers receive a new value.
 */
export const select: {
  <State, Selection>(
    selector: (state: State) => Selection,
    equals?: (value: Selection, next: Selection) => boolean,
  ): <Event>(self: ActorAtom<State, Event>) => ActorAtom<Selection, Event>;
  <State, Event, Selection>(
    self: ActorAtom<State, Event>,
    selector: (state: State) => Selection,
    equals?: (value: Selection, next: Selection) => boolean,
  ): ActorAtom<Selection, Event>;
} = dual(
  (args) => Atom.isAtom(args[0]),
  <State, Event, Selection>(
    self: ActorAtom<State, Event>,
    selector: (state: State) => Selection,
    equals: (value: Selection, next: Selection) => boolean = Object.is,
  ): ActorAtom<Selection, Event> => Atom.withEquality(Atom.map(self, selector), equals),
);

/**
 * Observe actor lifecycle without coupling it to domain state.
 * For an actor that effect-machine spawns, every call for one actor returns
 * the same Atom.
 */
export const lifecycle = <State extends { readonly _tag: string }, Event, Output>(
  actor: ActorRef<State, Event, Output>,
): Atom.Atom<ActorLifecycle<State, Output>> => actorAtoms(actor).lifecycle;

/**
 * Observe the latest accepted edge. The value remains after actor exit.
 * For an actor that effect-machine spawns, every call for one actor returns
 * the same Atom.
 */
export const latestTransition = <State extends { readonly _tag: string }, Event, Output>(
  actor: ActorRef<State, Event, Output>,
): Atom.Atom<TransitionInfo<State, Event> | undefined> => actorAtoms(actor).latestTransition;

/**
 * One field of the state. A union state gives the fields that all its states have.
 *
 * For an actor that effect-machine spawns, every call for one actor and field returns the same
 * Atom, so it can be called in a render.
 */
export const field: {
  <State extends { readonly _tag: string }, Name extends keyof State>(
    name: Name,
  ): <Event, Output>(actor: ActorRef<State, Event, Output>) => ActorAtom<State[Name], Event>;
  <State extends { readonly _tag: string }, Event, Output, Name extends keyof State>(
    actor: ActorRef<State, Event, Output>,
    name: Name,
  ): ActorAtom<State[Name], Event>;
} = dual(
  2,
  <State extends { readonly _tag: string }, Event, Output, Name extends keyof State>(
    actor: ActorRef<State, Event, Output>,
    name: Name,
  ): ActorAtom<State[Name], Event> =>
    // eslint-disable-next-line -- a family holds one type for all the names; `select` reads this one
    actorAtoms(actor).field(name) as unknown as ActorAtom<State[Name], Event>,
);

/** A reactive result for whether an actor can accept one event. */
export type CanAtom = Atom.Atom<AsyncResult.AsyncResult<boolean>>;

/** An event has a tag, and an actor has none. */
const startsWithActor = (args: IArguments): boolean => !("_tag" in args[0]);

/**
 * Observe whether an event has an enabled transition.
 *
 * The Atom reevaluates after each actor state or lifecycle change. It supports
 * pure and Effect predicates. Effect predicates use the context captured by the
 * actor. It answers `false` once the actor is final, stopped or defected.
 *
 * For an actor that effect-machine spawns, equal events and the same options return the same
 * Atom, so it can be called in a render.
 */
// @effect-diagnostics-next-line missingPipeableSignature:off -- it has both forms; the rule does not know the options
export const can: {
  <Event extends { readonly _tag: string }>(
    event: Event,
    options?: CanOptions,
  ): <State extends { readonly _tag: string }, Output>(
    actor: ActorRef<State, Event, Output>,
  ) => CanAtom;
  <State extends { readonly _tag: string }, Event, Output>(
    actor: ActorRef<State, Event, Output>,
    event: Event,
    options?: CanOptions,
  ): CanAtom;
} = dual(
  startsWithActor,
  <State extends { readonly _tag: string }, Event, Output>(
    actor: ActorRef<State, Event, Output>,
    event: Event,
    options?: CanOptions,
  ): CanAtom => actorAtoms(actor).can(new CanKey(event, options?.refresh, options?.signal)),
);

/**
 * `can` for an event with pure guards: a plain boolean, in the same render as the new state,
 * with no fiber and no `AsyncResult`. An Effect guard is a defect here; use `can` for it.
 */
// @effect-diagnostics-next-line missingPipeableSignature:off -- it has both forms; the rule does not know the options
export const canSync: {
  <Event extends { readonly _tag: string }>(
    event: Event,
    options?: CanOptions,
  ): <State extends { readonly _tag: string }, Output>(
    actor: ActorRef<State, Event, Output>,
  ) => Atom.Atom<boolean>;
  <State extends { readonly _tag: string }, Event, Output>(
    actor: ActorRef<State, Event, Output>,
    event: Event,
    options?: CanOptions,
  ): Atom.Atom<boolean>;
} = dual(
  startsWithActor,
  <State extends { readonly _tag: string }, Event, Output>(
    actor: ActorRef<State, Event, Output>,
    event: Event,
    options?: CanOptions,
  ): Atom.Atom<boolean> =>
    actorAtoms(actor).canSync(new CanKey(event, options?.refresh, options?.signal)),
);
