---
name: effect-machine
description: Type-safe state machines for Effect. Use when defining schema-first state and events, Effectful transitions, tasks, actors, typed input and output, Atom selectors, inspection, recovery, durability, supervision, or cluster entities with effect-machine.
---

## Navigation

```
What are you building?
├─ Defining states/events           → §Schema-First
├─ Writing transition handlers      → §Transitions
├─ Adding side effects              → §Effects
├─ Composing input and output       → §Input and Output
├─ Connecting a UI                  → §Effect Atom
├─ Testing machines                 → §Testing
├─ Running actors                   → §Actors
├─ Typed ask/reply                  → §Ask / Reply
├─ Recovery/durability              → §Lifecycle
└─ Timeouts / postpone              → §Timeouts, §Postpone
```

## Schema-First

States and events ARE schemas. `State({})` and `Event({})` produce tagged unions with constructors.

```ts
import { Schema } from "effect";
import { State, Event } from "effect-machine";

const S = State({
  Idle: {}, // empty → plain value: S.Idle
  Loading: { url: Schema.String }, // non-empty → constructor: S.Loading({ url })
});

const E = Event({
  Start: { url: Schema.String },
  Done: { data: Schema.Unknown },
  GetCount: Event.reply({}, Schema.Number), // reply-bearing event
  GetInfo: Event.reply({ id: Schema.String }, Schema.String), // payload + reply
});
```

**`.with()`** — construct from existing state and copy overlapping fields:

```ts
S.Active.with(state); // pick target fields from source
S.Active.with(state, { count: n + 1 }); // pick + override
```

The source must be a state of the same schema. A field that the source does not have, or has with another type, is required in the second argument. For other data, call the constructor.

**Fields of every state** go in `shared`, not in a spread per state. States stay flat, and a state can declare a field again to narrow it:

```ts
const S = State(
  { Editing: {}, Paying: { amount: Schema.Finite } },
  { shared: { orderId: Schema.String } },
);
S.Paying.with(state, { amount: 5 }); // copies orderId
S.with(state, { orderId: "o2" }); // any state; keeps its type
```

**Type guards / matching:**

```ts
S.$is("Loading")(value)                  // boolean type guard
S.$match(value, { Loading: (s) => ..., _: () => ... })  // pattern match
```

## Transitions

```ts
const machine = Machine.make({ state: S, event: E, initial: S.Idle })
  // Single state → event → handler
  .on(S.Idle, E.Start, ({ event }) => S.Loading({ url: event.url }))

  // Multi-state source
  .on([S.Loading, S.Retrying], E.Done, ({ event }) => S.Active({ data: event.data }))

  // Wildcard — any state (specific .on wins)
  .onAny(E.Cancel, () => S.Cancelled)

  // Reenter same state (re-triggers spawn effects + timeouts)
  .reenter(S.Active, E.Refresh, ({ state }) => S.Active.with(state))

  // Mark final states (actor stops, postpone buffer settles)
  .final(S.Done)
  .final(S.Cancelled);
```

Register repeated candidates for guarded edges. The first passing guard wins. An unguarded candidate is the fallback. `actor.can(event)` evaluates the same guards.

```ts
machine
  .when(
    S.Checking,
    E.Continue,
    ({ state }) => state.stock > 0,
    () => S.Accepted,
  )
  .on(S.Checking, E.Continue, () => S.Rejected)
  .immediate(S.Accepted, ({ state }) => S.Ready.with(state));
```

The `.when()` predicate can return a Boolean or `Effect<boolean, never, R>`. Predicate requirements flow into the machine type. Use `actor.can(event)` inside Effect. Use `actor.client.can(event)` outside Effect. Use `actor.client.canSync(event)` only when the candidate predicates are synchronous. Every `can` form answers `false` once the actor is final, stopped or defected, and runs no predicate then.

Immediate transitions settle before subscribers see state.

**Handler return types:**

```ts
// Pure: return new state
({ state, event }) => S.Next({ ... })

// Effectful: return Effect<State>
({ state }) => Effect.gen(function* () { ... return S.Next({ ... }) })

// With reply (for actor.ask — event must use Event.reply()):
({ state }) => Machine.reply(S.Same.with(state), state.count)
```

## Effects

### spawn — state-scoped, auto-cancelled on exit

```ts
machine.spawn(S.Loading, ({ state, self }) =>
  Effect.gen(function* () {
    const data = yield* fetchData(state.url);
    yield* self.send(E.Done({ data }));
  }),
);
```

An event from `self.send` or `self.client.send` here belongs to this state entry. The machine drops it when the entry has ended, also if the same state was entered again. A second event after one that leaves the state is dropped too. To signal after a state ends, use `.background`.

A final state takes no `.spawn`, no `.task` and no transitions: a call after `.final` does not compile, and `.final` throws a `FinalStateError` if the state already has handlers.

### task — spawn + auto-route success/failure

```ts
machine.task(S.Loading, ({ state }) => fetchData(state.url), {
  onSuccess: (data) => E.Done({ data }),
  onFailure: (_error) => E.Error,
});
```

`onFailure` receives only the typed Effect error. A defect stops the actor or starts supervision.

The options must give `onSuccess` unless `run` succeeds with a machine event, and `onFailure` unless `run` cannot fail (error type `never`):

```ts
// The run succeeds with an event and cannot fail: no handler.
machine.task(S.Loading, () => Effect.succeed(E.Error), {});
// The run succeeds with an event and can fail: onFailure.
machine.task(
  S.Loading,
  ({ state }) => fetchData(state.url).pipe(Effect.map((data) => E.Done({ data }))),
  { onFailure: () => E.Error },
);
// readCache cannot fail and succeeds with data: onSuccess.
machine.task(S.Loading, () => readCache, { onSuccess: (data) => E.Done({ data }) });
```

A type parameter counts through its constraint: `<Ev extends typeof E.Error>` needs no `onSuccess`. An `any` error needs `onFailure`. An optional or `fn | undefined` handler does not count as given. A missing handler is a TS2769 error that prints the last (one-state) overload. `'LoadError' is not assignable to type 'never'` means that `run` can fail: give `onFailure`; if `onFailure` is there, give `onSuccess` for a non-event value. `'number' is not assignable to type '<event union>'` means that a value that must be an event is not one: give `onSuccess` for a non-event value of `run`. If the handlers that `run` needs are there, or the text names other types, check each given handler: it must accept the type that `run` gives it (the value or the error) and return an event of the machine. A TS7006 on a handler parameter has the same cause. On a list of states the error names the states argument instead. To drop a handler, map the value to an event in `run`, or use `Effect.orDie`.

### invoke — the result goes to a state

Prefer it to `.task` when only this state uses the result. Declare no `Succeeded` / `Failed` events.

```ts
machine.invoke(S.Applying, applyCard, {
  onSuccess: ({ state, value }) => S.Applied.with(state, { balance: value }),
  onFailure: ({ state, error }) => S.Failed.with(state, { error }),
});
```

- `onSuccess` is required; `onFailure` is required unless the run cannot fail.
- A handler returns a state, or an Effect of a state. Branch with `if`; there is no guard.
- `state` is the state now, not at entry. In `.task` handlers it is the state at entry.
- A handler that returns the same state does not run the call again.
- In a test: `Machine.outcome(machine, applyCard, Result.succeed(20))` is the event for `Machine.step`, `explore` and `replay`.
- An event that only a `.spawn` sends: publish the actor as `Pick<ActorRef<State, PublicEvent>, "send" | "can" | "snapshot" | "subscribe">`.

### Restart one effect, not its siblings

`.reenter` restarts every effect of the state. For one effect: `.spawn` with `SubscriptionRef.changes(self.state)`, `Stream.map` to the value, `Stream.changes`, then `Stream.switchMap` (newest wins) or `FiberHandle.run(handle, effect, { onlyIfMissing: true })` (first wins). Put the value in the result event and compare it in the handler: a result can already be in the queue when the value changes.

### background — machine-lifetime (not state-scoped)

```ts
machine.background(({ self }) =>
  Stream.fromSchedule(Schedule.spaced("10 seconds")).pipe(
    Stream.runForEach(() => self.send(E.Heartbeat)),
  ),
);
```

## Effect Services

Task, spawn, background, and Effectful transition handlers can use standard Effect services:

```ts
class Notifier extends Context.Service<
  Notifier,
  { readonly notify: (message: string) => Effect.Effect<void> }
>()("app/Notifier") {}

const machine = Machine.make({ state: S, event: E, initial: S.Idle }).spawn(S.Done, ({ state }) =>
  Effect.flatMap(Notifier, (notifier) => notifier.notify(`Done: ${state.id}`)),
);

const actor =
  yield * Machine.spawn(machine).pipe(Effect.provideService(Notifier, { notify: Effect.log }));
yield * actor.start;
```

`Machine.spawn` captures the current Effect context. A later `actor.start` keeps those services. All handler requirements remain in the machine type until the caller provides them.

The `.when()` predicate can return a Boolean or an Effect that returns a Boolean. A transition handler can return a state or an Effect that returns a state. Both error channels must be `never`.

## Input and Output

```ts
const machine = Machine.make({
  state: S,
  event: E,
  initial: (input: { readonly id: string }) => S.Loading(input),
}).final(S.Done, ({ state }) => state.value);

const output = yield * Machine.run(machine, { input: { id: "item-1" } });
```

- Input creates initial state. It does not replace Effect context.
- Output is separate from the retained final state.
- `Machine.run` starts, awaits output, and always stops one autonomous actor.
- Compose autonomous runs with `Effect.flatMap` or `Effect.gen`.
- Use a parent machine for an interactive multi-phase UI.
- Do not add an action queue. Use Effect handlers.

## Ask / Reply

Events declare reply schemas via `Event.reply(fields, schema)`. Handlers must use `Machine.reply()`:

```ts
const E = Event({
  GetCount: Event.reply({}, Schema.Number), // askable
  Reset: {}, // not askable
});

// Handler — Machine.reply() required for reply-bearing events
machine.on(S.Active, E.GetCount, ({ state }) => Machine.reply(S.Active.with(state), state.count));

// Caller — return type inferred from schema
const count = yield * actor.ask(E.GetCount); // number
// actor.ask(E.Reset) — TYPE ERROR (no reply schema)
```

**Rules:**

- `Event.reply({}, schema)` — empty payload + reply; `Event.reply({ id: Schema.String }, schema)` — payload + reply
- Handler for reply-bearing event MUST return `Machine.reply(state, value)` — plain state return is a type error
- Handler for non-reply event CANNOT return `Machine.reply()` — type error
- `.onAny()` handlers cannot provide replies — use specific `.on()` for reply events
- Reply decode mismatch (handler returns wrong type) = defect at runtime
- Cluster: `Ask` RPC propagates replies through entity boundary

## Timeouts

gen_statem-style. Timer starts on state entry, cancels on exit:

```ts
machine.timeout(S.Loading, {
  duration: Duration.seconds(30),
  event: E.Timeout,
});

// Dynamic duration from state
machine.timeout(S.Retrying, {
  duration: (state) => Duration.seconds(state.backoff),
  event: E.GiveUp,
});
```

`.reenter()` restarts the timer with fresh state values.

## Postpone

gen_statem-style. Buffered events drain FIFO on state change, looping until stable:

```ts
machine.postpone(S.Connecting, E.Data).postpone(S.Connecting, [E.Data, E.Command]);
```

Multi-stage: if a drained event causes another state change, postponed events re-drain.

## Actors

### Machine.spawn — standalone, unstarted actor

`Machine.spawn` returns a **cold** actor. Call `actor.start` to fork the event loop. Events sent before `start()` are queued.

```ts
const actor = yield * Machine.spawn(machine);
yield * actor.start;

// With options
const actor = yield * Machine.spawn(machine, { id: "my-id", hydrate: savedState });
yield * actor.start;
```

Call `actor.stop` when you manage the actor lifetime. Use `Machine.scoped(effect)` to bridge
`Scope.Scope` to `ActorScope` and attach automatic cleanup. Ambient `Scope.Scope` does not attach cleanup.

### ActorRef API

| Method                 | Description                                                         |
| ---------------------- | ------------------------------------------------------------------- |
| `start`                | Fork event loop + effects (required after `Machine.spawn`)          |
| `send(event)`          | Fire-and-forget                                                     |
| `call(event)`          | Request-reply → `ProcessEventResult`                                |
| `ask(event)`           | Typed reply (event must have `Event.reply()` schema)                |
| `snapshot`             | Current state                                                       |
| `changes`              | `Stream<State>` (SubscriptionRef-backed)                            |
| `transitions`          | `Stream<{ fromState, toState, event }>` (PubSub-backed edge stream) |
| `waitFor(S.X)`         | Wait for state, or fail with `ActorStoppedError` once stopped       |
| `sendAndWait(ev, S.X)` | Send + wait, or fail with `ActorStoppedError` once stopped          |
| `awaitFinal`           | Wait for final state, or fail with `ActorStoppedError` once stopped |
| `awaitOutput`          | Wait for typed machine output                                       |
| `awaitExit`            | Wait for terminal exit                                              |
| `sync.*`               | Sync variants for non-Effect boundaries                             |

### ActorSystem — registry + lifecycle (auto-starts)

`system.spawn` auto-starts — no `actor.start` needed.

```ts
const system = yield * ActorSystemService;
const actor = yield * system.spawn("id", machine); // auto-started
const maybe = yield * system.get("id"); // Option<ActorRef>
yield * system.stop("id"); // boolean
system.actors; // ReadonlyMap snapshot
system.events; // Stream<SystemEvent>
```

### Child actors

```ts
machine.spawn(S.Active, ({ self }) =>
  Effect.gen(function* () {
    const child = yield* self.spawn("worker", workerMachine).pipe(Effect.orDie);
    yield* child.send(WorkerEvent.Start);
    // auto-stopped when parent exits Active
  }),
);
```

### ActorHost.onOutput — a hosted child reports to its owner

`host.host(input).pipe(ActorHost.onOutput((output) => self.send(E.ChildDone({ output }))))`: runs the handler with the output, then keeps the final actor for its readers until the scope closes. Do not write `awaitOutput` + `catchTag("ActorStoppedError")` + `Effect.never` by hand. `isExited(lifecycle)` is the check for final, stopped or defected.

## Lifecycle

**A state that is saved or sent: `State.serializable(states, { shared })`.** Every field must encode to JSON. `Schema.fromJsonString(MyState)` is the codec to text. Replace `Schema.Date` by `DateFromString`, `Schema.UndefinedOr` and `Schema.optional` by `NullOr` or `optionalKey`, `Schema.Unknown` by `Schema.Json`; keep leases, signals and functions in a service or the input. The encoded form is the one of `State`, so old snapshots load. `assertLaws` checks each visited state with the law `persist`.

Recovery + Durability hooks for persistence. Passed via `lifecycle` option on `Machine.spawn` / `system.spawn`.

```ts
const actor =
  yield *
  Machine.spawn(machine, {
    lifecycle: {
      recovery: {
        // Runs during actor.start. Return Some to override initial state, None for cold start.
        resolve: ({ actorId, generation, machineInitial }) =>
          storage.get(actorId).pipe(Effect.map(Option.fromNullable)),
      },
      durability: {
        // Runs after each committed transition
        save: ({ actorId, generation, previousState, nextState, event }) =>
          storage.set(actorId, nextState),
        // Optional sync filter — skip uninteresting transitions
        shouldSave: (state, prev) => state._tag !== prev._tag,
      },
    },
  });
yield * actor.start;
```

| Interface          | When it runs                                     | Receives                                                   |
| ------------------ | ------------------------------------------------ | ---------------------------------------------------------- |
| `Recovery<S>`      | During `actor.start` (and supervision restart)   | `{ actorId, generation, machineInitial }`                  |
| `Durability<S, E>` | After each state commit, before reply settlement | `{ actorId, generation, previousState, nextState, event }` |

- `generation` — 0 = cold start, 1+ = supervision restart
- `hydrate` overrides recovery — `Machine.spawn(machine, { hydrate: state })` skips `resolve` entirely
- `Lifecycle<S, E>` = `{ recovery?, durability? }` — both optional

### Replay + Hydrate

```ts
// Restore from snapshot
const actor = yield * Machine.spawn(machine, { hydrate: loadedState });
yield * actor.start;

// Restore from event log
const state = yield * Machine.replay(machine, events);
const actor = yield * Machine.spawn(machine, { hydrate: state });
yield * actor.start;

// Restore from snapshot + tail events
const state = yield * Machine.replay(machine, tailEvents, { from: snapshot });
const actor = yield * Machine.spawn(machine, { hydrate: state });
yield * actor.start;
```

**Machine.replay semantics:**

- Folds events through transition handlers (pure or effectful)
- `self.send`/`self.spawn` are no-ops (stubbed)
- Spawn effects, background effects, timeouts do NOT run
- Postpone rules respected (loop until stable)
- Final state stops replay
- Unhandled events silently skipped (`onUnhandled` applies to live actors only)

## Testing a machine

```ts
import { assertLaws } from "effect-machine/testing";

it.effect("holds the laws of a machine", () =>
  assertLaws(orderMachine, {
    layer: OrderApiFake, // built two times per run: for the actor and for the model
    events: [Event.Submit({ id: "1" }), Event.Cancel], // default: any event of the schema
    waits: [2500], // the durations of the machine, in ms on the test clock
    check: ({ states }) => expect(states.filter(isPaid).length).toBeLessThan(2), // your own rule
  }),
);
```

`assertLaws` sends generated events and waits to a live actor and compares each step with `Machine.step`. A failure names the law and prints a minimal script; paste its `run: { script, order }` into the options to replay it.

- Laws: `step` (a handler reads outside state), `defect`, `immutable` (a state changed in place), `final`, `effects` (started again on re-entry), `leak` (a fiber outlives its state), `postpone`, `stale`, `rest` (endless events), `stuck` (no way out, not final).
- `skip: ["leak"]` turns off a law that the machine breaks for a reason. `input` is needed when the machine has one.
- The result has `unvisitedStates` and `untakenEvents`: assert on them, or a run that reaches little stays green.
- Give events that lead somewhere (`events`), and all durations (`waits`). `runs` (100) and `maxLength` (50) set the effort.
- `check` can return an Effect that reads the services of the actor, for example a fake that records calls.
- `runs(machine, options)` is the generator, for `it.effect.prop`.

## Testing one path

```ts
import { simulate, assertPath, assertReaches, createTestHarness } from "effect-machine";

// Simulate — run events, get all states
const { states, finalState } = yield * simulate(machine, [E.Start, E.Done]);

// Assertions
yield * assertPath(machine, events, ["Idle", "Loading", "Done"]);
yield * assertReaches(machine, events, "Done");
yield * assertNeverReaches(machine, events, "Error");

// Test harness — step-by-step
const harness = yield * createTestHarness(machine);
yield * harness.send(E.Start);
expect(harness.state._tag).toBe("Loading");

// Definition — frozen snapshot of every registration, for coverage tests
const definition = Machine.definition(machine);
const registered = definition.states.flatMap((state) =>
  state.transitions.map((transition) => `${state.tag}/${transition.event}`),
);
```

Both `simulate` and `createTestHarness` accept `Machine` directly.

Property tests and model checks use the machine as the model:

```ts
const step = yield * Machine.step(machine, state, event); // step.state, step.outcome, step.start, step.stop
const found = yield * Machine.explore(machine, { events: [E.Start, E.Done] });
expect(found.states.filter(({ state }) => !isSafe(state))).toEqual([]);
expect(found.unreachable).toEqual([]);
expect(Machine.audit(machine)).toEqual({ unhandledEvents: [], stuckStates: [] });
```

`Machine.audit` reads registrations only. A live actor ignores an event with no handler; set `onUnhandled: "warn"` or `"fail"` in `Machine.make` to see it, or read `@machine.unhandled` in an inspector.

Offer the events that tasks and timers send too: `explore` runs no effects. Use `stepSync` and `exploreSync` when no guard or handler returns an Effect; they need no services.

`Machine.definition` lists per state: `transitions` (in runtime candidate order), `immediate`, `effects` (spawn/task/timeout), `postponed` and `final`; per machine: `anyState` and `background`. It reports names, not targets: handlers compute targets at run time. Use `Machine.replay` to find a target. A spawn reports `options.name`, else the handler's function name. An `Effect.fn` handler has no function name: write `.spawn(S.X, Effect.fn("App.watchX")(watchX), { name: "watchX" })`.

## Effect Atom

```ts
import * as ActorAtom from "effect-machine/atom";

const stateAtom = ActorAtom.make(actor);
const countAtom = ActorAtom.select(stateAtom, (state) => state.count);
const lifecycleAtom = ActorAtom.lifecycle(actor);
const transitionAtom = ActorAtom.latestTransition(actor);
const labelAtom = ActorAtom.field(actor, "label"); // one field, same Atom for each call
const canStartAtom = ActorAtom.can(actor, E.Start); // AsyncResult; Effect guards too
const canStopAtom = ActorAtom.canSync(actor, E.Stop, { refresh, signal }); // boolean; pure guards
```

The actor owns state. Atom writes send events. For an actor that effect-machine spawns, `make`, `field`, `lifecycle`, `latestTransition`, `can` and `canSync` return the same Atom for each call with one actor and equal arguments; they read shared source Atoms, and each source holds one actor subscription for each registry that mounts it, so render code needs no memo for them. `select` returns a new Atom per call. `refresh` is an Atom the guard reads outside the actor; after an abort of `signal` the answer is `false`. Selected Atoms publish only when their selected value changes. Capability Atoms publish only when the Boolean answer changes. React uses `useAtomSuspense`. Solid uses `useAtomResource` inside Suspense. Keep exit-animation data in the next or final machine state.

## Inspection

Provide `InspectorService` when the actor is allocated. Inspection reports actor spawn, event receipt, named guard results, named transition operations, transitions, state-owned Effects, task phases, defects, actor stop, and actor generation.

Use `consoleInspector()` for Effect logs, `tracingInspector()` for traces, and `collectingInspector(events)` for tests.

## Gotchas

- **`Machine.spawn` returns unstarted actor** — must call `yield* actor.start`. `system.spawn` auto-starts.
- **Services are provided through Effect** — provide them when `Machine.spawn` allocates the actor
- **Empty state = value, non-empty = constructor** — `S.Idle` vs `S.Loading({ url })`
- **Spawn effects re-run on hydrate** — `Machine.spawn({ hydrate })` re-runs spawn effects for the hydrated state (timers, scoped resources)
- **`hydrate` overrides recovery** — `resolve()` is never called when `hydrate` is set
- **`transitions` is observational** — PubSub-backed, late subscribers miss edges. Not a durability guarantee.
- **Effectful handlers in replay** — replay runs handlers but stubs `self`/`system`. Side effects through `self.send` are no-ops.
- **`ask()` requires reply schema** — only events with `Event.reply()` accepted; non-reply events are type errors
- **Reply decode failure = defect** — if handler returns wrong type, actor dies (broken handler, not business logic)
- **Effectful transition errors are `never`** — convert expected failures to states or events
- **No machine action API** — use transitions, tasks, scoped Effects, and Effect composition
- **Examples** — use the runnable workspace under `examples/`
