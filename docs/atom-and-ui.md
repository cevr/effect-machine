# Atom and UI integration

Import the framework-neutral adapter from one subpath:

```ts
import * as ActorAtom from "effect-machine/atom";
```

The actor remains the state owner. A writable Actor Atom reads actor state and sends actor events.

```ts
const stateAtom = ActorAtom.make(actor);
const countAtom = ActorAtom.select(stateAtom, (state) => state.count);
```

Acquire a named actor from an `ActorSystem` with a typed key. The acquisition suspends while the key is absent. It follows a later actor generation without a second actor registry.

```ts
const CounterActor = actorSystemKey<CounterState, CounterEvent>("counter");
const actorAtom = ActorAtom.acquire(system, CounterActor);
const actor = useAtomSuspense(actorAtom).value;
```

Use `ActorAtom.fromSystem(system, key)` when the UI must render absence as `Option.none()` instead of suspending.

Selected Atoms publish only when their selected value changes. Pass an equality function when the selector returns a new object.

```ts
const totalAtom = ActorAtom.select(
  stateAtom,
  (state) => ({ cents: state.totalCents }),
  (value, next) => value.cents === next.cents,
);
```

`ActorAtom.lifecycle(actor)` exposes actor startup and exit. `ActorAtom.latestTransition(actor)` exposes the last accepted edge. Both retain their terminal value.

For an actor that effect-machine spawns, `make`, `field`, `lifecycle`, `latestTransition`, `can` and `canSync` return the same Atom for every call with one actor and equal arguments. A hand-built `ActorRef`, such as a test double, gets a new Atom on each call. They read three shared source Atoms: state, lifecycle and latest transition. Each source holds one actor subscription for each registry that mounts it. Call them during render without a memo. `can` Atoms and `Atom.withLabel` copies read the same sources and add no subscription. The actor ref holds the shared Atoms, so the cache adds no global root. A mounted Atom keeps its actor until it unmounts. `select` builds a new Atom on each call, because a selector is a function; memoize it when a hook needs a stable Atom, or read one field with `ActorAtom.field(actor, "count")`.

## Transition capability

Create one reactive capability Atom for an event:

```ts
const canCheckoutAtom = ActorAtom.can(actor, Event.Checkout);
```

The Atom evaluates the same `.when()` predicates as the actor. It supports Boolean and Effect predicates. It reevaluates after actor state and lifecycle changes, and answers `false` once the actor is final, stopped or defected. Effect predicates use the context captured by the actor. React can read it with `useAtomSuspense`. Solid can read it with `useAtomResource`.

When the guards of the event are pure, use `canSync`. It holds a plain boolean, in the same render as the new state:

```ts
const canAdd = useAtomValue(ActorAtom.canSync(actor, Event.Add({ itemId })));
```

An Effect guard is a defect in `canSync`.

Both accept options:

- `refresh`: an Atom that the guard depends on outside the actor. The guard is asked again when it changes.
- `signal`: the `AbortSignal` of the owner. After the abort the answer is `false`, and a guard that runs is interrupted.

The Atom gives the UI a preview. The actor evaluates the predicate again when it processes the event. Use `actor.call(event)` when the caller must inspect the authoritative `transitioned` result.

## Suspense-owned actor startup

Create the actor as an Effect Atom value:

```ts
const actorAtom = Atom.make(Machine.scoped(spawnActor));
```

- React reads it with `useAtomSuspense`.
- Solid reads it with `useAtomResource` inside `Suspense`.
- The Atom registry scope owns actor cleanup.

## Selectors and renders

Subscribe to domain selections. Do not subscribe every component to the complete state.

- The React performance test proves that a label change does not render the count or status view.
- The Solid performance test proves that a label change does not run the count or status computation.
- A selected view updates once when its selected value changes.

## Exit animations

An external store can publish the next state before an exit animation removes the old tree. Do not repair this with a component hook that keeps an arbitrary last value.

Model the retained display value in the machine state:

```ts
const ScreenState = State({
  Active: { title: Schema.String },
  Done: { title: Schema.String },
});

machine.on(ScreenState.Active, Event.Finish, ({ state }) => ScreenState.Done.with(state));
```

The old tree can read `title` during exit. The final state is still available after the actor exits.

See the working [React application](../examples/react/src/app.tsx), [React render test](../examples/react/src/selector-performance.perf.tsx), [Solid application](../examples/solid/src/app.tsx), and [Solid computation test](../examples/solid/src/selector-performance.perf.tsx).
