# effect-machine Skill

Quick reference for AI agents working with effect-machine.

## What It Is

Type-safe state machines for Effect. Schema-first API.

## Core Pattern

```ts
import { Machine, State, Event } from "effect-machine";

// 1. Define schemas
const MyState = State({
  Idle: {},
  Loading: { url: Schema.String },
  Done: { data: Schema.Unknown },
});

const MyEvent = Event({
  Start: { url: Schema.String },
  Complete: { data: Schema.Unknown },
});

// 2. Build machine
const machine = Machine.make({
  state: MyState,
  event: MyEvent,
  initial: MyState.Idle,
})
  .on(MyState.Idle, MyEvent.Start, ({ event }) => MyState.Loading({ url: event.url }))
  .on(MyState.Loading, MyEvent.Complete, ({ event }) => MyState.Done({ data: event.data }))
  .final(MyState.Done);
```

## Key Methods

| Method                                 | Purpose                                 |
| -------------------------------------- | --------------------------------------- |
| `.on(state, event, handler)`           | Add transition                          |
| `.when(state, event, predicate, h)`    | Add conditional transition              |
| `.on([stateA, stateB], event, h)`      | Multi-state transition                  |
| `.onAny(event, handler)`               | Wildcard (any state, specific .on wins) |
| `.reenter(state, event, handler)`      | Force lifecycle on same-state           |
| `.reenterWhen(state, event, p, h)`     | Conditional forced lifecycle            |
| `.immediate(state, handler)`           | Eventless transition until stable       |
| `.immediateWhen(state, p, handler)`    | Conditional eventless transition        |
| `.spawn(state, handler, { name? })`    | State-scoped effect (auto-cancelled)    |
| `.timeout(state, { duration, event })` | State timeout (gen_statem)              |
| `.postpone(state, event/events)`       | Postpone event in state (gen_statem)    |
| `.background(handler)`                 | Machine-lifetime effect                 |
| `.final(state)`                        | Final state: takes no handlers          |

An event that a `.spawn` sends belongs to its state entry: the machine drops it when that entry has
ended, also if the same state was entered again. To signal after a state ends, use `.background`.

Call `.final` before the handlers: a later handler on that state then does not compile. After the
handlers, `.final` throws a `FinalStateError` if the state has one.

Use `self.client` in a host callback that must send or observe state synchronously. Use
`self.state` and `self.latestTransition` in Effect workflows. A background resource receives the
actor generation Scope. The runtime closes that Scope when the actor generation stops.

## State.with()

Construct state from existing source:

```ts
// Per-variant: preserve fields, override specific ones
State.Active.with(state, { count: state.count + 1 });

// Cross-state: picks only target fields
State.Shipped.with(processingState, { trackingId: "TRACK-123" });

// Empty variant
State.Idle.with(anyState); // → { _tag: "Idle" }

// Union-level: dispatches to correct variant based on _tag
// Preserves specific variant subtype — no switch needed
const updated = MyState.with(state, { queue: newQueue });
```

The source must be a state of the same schema. A field that the source does not have, or has with another type, is required in the second argument. For other data, call the constructor: `State.Active({ count: 0 })`.

## Effect Services

```ts
class Api extends Context.Service<Api, { readonly fetch: (url: string) => Effect.Effect<Data> }>()(
  "app/Api",
) {}

const machine = Machine.make({ state, event, initial }).task(
  State.Loading,
  ({ state }) => Effect.flatMap(Api, (api) => api.fetch(state.url)),
  { onSuccess: (data) => Event.Loaded({ data }) },
);

const actor = yield * Machine.spawn(machine).pipe(Effect.provideService(Api, { fetch: Http.get }));
yield * actor.start;
```

Task, spawn, background, transition handlers, and `.when()` predicates can require Effect services.

Guards are named and ordered. The first passing candidate wins. An unguarded candidate is a fallback.

```ts
machine.when(
  State.Idle,
  Event.Go,
  ({ state }) => state.allowed,
  ({ state }) =>
    Effect.gen(function* () {
      const audit = yield* Audit;
      yield* audit.record(state);
      return State.Ready;
    }),
);
```

Transition Effects finish before state subscribers run. Their error channel must be `never`. Convert expected failures to states or events. `.immediate()` edges also settle before state subscribers run.

`Machine.spawn` captures the current Effect context. A later `actor.start` keeps those services.

All handler and predicate requirements flow into the machine type. `Machine.spawn(machine)` and `system.spawn(id, machine)` keep those requirements until the caller provides them.

Use the Effect context as the only runtime requirement channel. Use `.task()` for work that sends a completion event. Use `.spawn()` for state-owned work. Use `.background()` for actor-owned work. Use an Effectful transition only when its result must select the next state before the mailbox can continue.

`.task()` options must give `onSuccess` unless `run` succeeds with a machine event, and `onFailure` unless `run` cannot fail (error type `never`). A type parameter counts through its constraint. A missing handler is a TS2769 error. `'LoadError' is not assignable to type 'never'` means that `run` can fail: give `onFailure`; if `onFailure` is there, give `onSuccess` for a non-event value. `'number' is not assignable to type '<event union>'` means that a value that must be an event is not one: give `onSuccess` for a non-event value of `run`. If the handlers that `run` needs are there, or the text names other types, check each given handler: it must accept the type that `run` gives it (the value or the error) and return an event of the machine. An optional or `fn | undefined` handler is not there. A TS7006 on a handler parameter has the same cause. On a list of states the error names the states argument instead. To drop a handler, map the value to an event in `run`, or use `Effect.orDie`.

## Input, Output, and Composition

```ts
const machine = Machine.make({
  state,
  event,
  initial: (input: { readonly id: string }) => State.Loading({ id: input.id }),
}).final(State.Done, ({ state }) => state.value);

const actor = yield * Machine.spawn(machine, { input: { id: "item-1" } });
yield * actor.start;
const output = yield * actor.awaitOutput;
```

- Input creates the initial state. It does not replace Effect context.
- Output is separate from the retained final state.
- Compose autonomous runs with `Effect.flatMap` or `Effect.gen`.
- Use `Machine.run(machine, options)` to start, await output, and always stop one autonomous actor.
- Use a parent machine when interactive phases must remain visible together.
- Do not add an action queue. Model external work with Effect handlers.

## Running Actors

**Simple (no registry):**

```ts
const program = Effect.gen(function* () {
  const actor = yield* Machine.spawn(machine);
  yield* actor.start;
  yield* actor.send(Event.Start({ url: "/api" }));
  const state = yield* actor.waitFor(MyState.Done);
});

Effect.runPromise(Effect.scoped(program));
```

**With registry/persistence:**

```ts
const program = Effect.gen(function* () {
  const system = yield* ActorSystemService;
  const actor = yield* system.spawn("id", machine);
  // ...
});

Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(ActorSystemDefault))));
```

## ActorRef API

| Method                           | Description                                 |
| -------------------------------- | ------------------------------------------- |
| `actor.send(event)`              | Fire-and-forget (queue event)               |
| `actor.call(event)`              | Request-reply, returns `ProcessEventResult` |
| `actor.ask(event)`               | Typed reply (event must have `Event.reply`) |
| `actor.waitFor(State.X)`         | Wait for state/fn, or `ActorStoppedError`   |
| `actor.sendAndWait(ev, State.X)` | Send + wait, or `ActorStoppedError`         |
| `actor.awaitFinal`               | Wait for final, or `ActorStoppedError`      |
| `actor.awaitOutput`              | Wait for typed final output                 |
| `actor.awaitExit`                | Completes when this actor stops             |
| `actor.drain`                    | Process remaining queue, then stop          |
| `actor.snapshot`                 | Get current state                           |
| `actor.client.send(event)`       | Fire-and-forget outside Effect              |
| `actor.client.stop()`            | Start a stop outside Effect                 |
| `actor.client.getSnapshot()`     | Get state outside Effect                    |
| `actor.client.matches(tag)`      | Check a state tag outside Effect            |
| `actor.client.canSync(event)`    | Check Boolean predicates outside Effect     |
| `actor.client.can(event)`        | Promise check for all predicates            |
| `actor.lifecycle`                | Observable actor lifecycle                  |
| `actor.latestTransition`         | Retained latest accepted edge               |
| `actor.subscribe(fn)`            | Sync callback, returns unsubscribe          |
| `actor.system`                   | Access the actor's `ActorSystem`            |
| `actor.children`                 | Child actors (`ReadonlyMap`)                |

Every `can` form, `ActorAtom.can` included, answers `false` once the actor is final, stopped or defected, and runs no predicate then.

## ask / reply

Events declare reply schemas via `Event.reply()`. Handlers use `Machine.reply()`:

```ts
const MyEvent = Event({
  GetCount: Event.reply({}, Schema.Number),  // askable
  Reset: {},                                  // not askable
});

.on(State.Active, Event.GetCount, ({ state }) =>
  Machine.reply(state, state.count),
)

const count = yield* actor.ask(Event.GetCount);  // number — type inferred from schema
// actor.ask(Event.Reset) — compile error (no reply schema)
```

Deferred replies via `Machine.deferReply()` — spawn handler settles later via `self.reply(value)`.

Fails with `NoReplyError` if handler doesn't reply, `ActorStoppedError` on stop.

## Timeout & Postpone

```ts
// State timeout — timer auto-cancelled on state exit
machine.timeout(State.Loading, {
  duration: Duration.seconds(30),
  event: Event.Timeout,
});

// Event postpone — buffered, drained on next state change
machine.postpone(State.Connecting, [Event.Data, Event.Cmd]);
```

## ProcessEventResult

Returned by `actor.call(event)`:

```ts
interface ProcessEventResult<S> {
  newState: S;
  previousState: S;
  transitioned: boolean;
  lifecycleRan: boolean;
  isFinal: boolean;
  hasReply: boolean;
  reply?: unknown;
  postponed: boolean;
  transitions: ReadonlyArray<{ previousState: S; newState: S; event: E }>;
}
```

## System Observation

```ts
// Sync callback — ActorSpawned / ActorStopped events
const unsub = system.subscribe((event) => console.log(event._tag, event.id));

// Sync snapshot of all registered actors
const actors: ReadonlyMap<string, ActorRef> = system.actors;

// Async stream (late subscribers miss prior events)
system.events.pipe(Stream.take(10), Stream.runCollect);
```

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
// Simulate (no spawn effects)
const result = yield * simulate(machine, [Event.Start, Event.Complete]);
expect(result.finalState._tag).toBe("Done");

// Assert path
yield * assertPath(machine, events, ["Idle", "Loading", "Done"]);

// Real actor — call-based testing
const actor = yield * Machine.spawn(machine);
const result = yield * actor.call(Event.Start);
expect(result.transitioned).toBe(true);
expect(result.newState._tag).toBe("Loading");

// Definition — frozen snapshot of every registration, for coverage tests
const definition = Machine.definition(machine);
const registered = definition.states.flatMap((state) =>
  state.transitions.map((transition) => `${state.tag}/${transition.event}`),
);
```

`Machine.step(machine, state, event)` gives one step without an actor: `state`, `outcome`, `transitions`, `stop`, `start`, `final`, `reply`. `Machine.explore(machine, { events, key?, maxStates? })` walks every reachable state: `states` (each with a shortest `path`), `edges`, `unreachable`, `deadEvents`, `notOffered`, `stuck`. `Machine.graph(machine)` lists states and edges without targets. `stepSync` and `exploreSync` are plain functions, for a machine without Effects in guards and handlers.

`Machine.audit(machine)` gives `unhandledEvents` (no state handles them) and `stuckStates` (not final, no way out), from the registrations only. An inspector gets `@machine.unhandled` (`reason`: `no-handler` or `rejected`) for an event that no handler took. `Machine.make({ onUnhandled })` is `"ignore"` (default), `"warn"` or `"fail"` (an `UnhandledEventError` defect).

`Machine.definition` reports registrations and names (`method`, `handlerName`, `guardName`, task names, spawn names), not targets. A spawn reports `options.name`, else the handler's function name. An `Effect.fn` handler has no function name: pass `{ name }` as the third `.spawn` argument. Use `Machine.replay` to find a target.

## Effect Atom

Use `effect-machine/atom` with an Effect Atom framework binding.

```ts
import * as ActorAtom from "effect-machine/atom";

const actorAtom = ActorAtom.make(actor);
const countAtom = ActorAtom.select(actorAtom, (state) => state.count);
const lifecycleAtom = ActorAtom.lifecycle(actor);
const latestTransitionAtom = ActorAtom.latestTransition(actor);
const canStartAtom = ActorAtom.can(actor, Event.Start);
```

The Atom value is actor state. Atom writes send actor events. A selected Atom stays writable.

For an actor that effect-machine spawns, `make`, `lifecycle` and `latestTransition` return the same Atom for each call with one actor, and they read shared source Atoms: each source holds one actor subscription for each registry that mounts it (`can` and `Atom.withLabel` copies add none). Call `make`, `lifecycle` and `latestTransition` in render without a memo. `select` and `can` return a new Atom per call.

For a Suspense-owned actor, create it through an effect-backed Atom:

```ts
const actorResource = Atom.make(Machine.scoped(spawnActor));
```

Use `useAtomSuspense` in React. Use `useAtomResource` in Solid. The Atom scope stops the actor when the resource is released.

An exit animation can keep a screen mounted after a final transition. Keep required display fields in the final state. Do not retain the last selector value in component state or a ref.

## Critical Gotchas

1. **Empty structs are values**: `State.Idle` not `State.Idle()`
2. **yield after send**: `yield* Effect.yieldNow` to process events
3. **simulate skips spawn**: Use real actors for spawn effect tests
4. **Same-state skips lifecycle**: Use `.reenter()` to force
5. **Never throw in Effect.gen**: Use `yield* Effect.fail()`
6. **`.onAny()` is fallback**: Specific `.on()` always takes priority
7. **Services at allocation time**: provide Effect services when `Machine.spawn` allocates the actor
8. **call vs send**: `send` = fire-and-forget, `call` = request-reply, `ask` = typed reply
9. **Non-Effect code**: Use `actor.client`. React and Solid should use Actor Atoms.
10. **ActorStoppedError**: Pending `call`/`ask` Deferreds settled on stop
11. **Error reporters at spawn**: provide `ErrorReporter.layer` where the actor is spawned. Lifecycle owners report each generation defect, restart-step failure, and final output defect to those reporters. Pure interruption does not report.

## Cluster / Entity Machines

Wire machines to `@effect/cluster` for distributed actors:

```ts
import { toEntity, EntityMachine, PersistenceAdapter } from "effect-machine/cluster";

const OrderEntity = toEntity(orderMachine, { type: "Order" });

const OrderEntityLayer = EntityMachine.layer(OrderEntity, orderMachine, {
  initializeState: (entityId) => OrderState.Pending({ orderId: entityId }),
  persistence: { strategy: "journal" }, // or "snapshot" (default)
});
```

Input machines require `input: (entityId) => Input`. Use `initializeState` only to override the complete initial state.

| Export                                        | Purpose                                                             |
| --------------------------------------------- | ------------------------------------------------------------------- |
| `toEntity(machine, { type })`                 | Generate `Entity` definition with Send/Ask/GetState/WatchState RPCs |
| `EntityMachine.layer(entity, machine, opts?)` | Wire machine to cluster Entity layer                                |
| `makeEntityActorRef(client, id)`              | Typed client wrapper (send/ask/snapshot/watch/waitFor)              |
| `PersistenceAdapter`                          | Service tag for storage backend                                     |
| `makeInMemoryPersistenceAdapter`              | In-memory adapter for testing                                       |

**Persistence strategies:**

- **snapshot**: background scheduler + deactivation finalizer. No journal.
- **journal**: inline event append on each RPC, replay on reactivation. Deactivation snapshot as fallback.

**EntityMachineOptions:** `input`, `initializeState`, `maxIdleTime`, `mailboxCapacity`, `disableFatalDefects`, `defectRetryPolicy`, `persistence`

## Files

| File                                 | Purpose                                |
| ------------------------------------ | -------------------------------------- |
| `machine.ts`                         | Machine builder                        |
| `schema.ts`                          | State/Event schemas and copy helpers   |
| `actor.ts`                           | ActorSystem, event loop                |
| `testing.ts`                         | simulate, harness                      |
| `step.ts`                            | Machine.step, initialStep              |
| `graph.ts`                           | Machine.graph, explore                 |
| `internal/runtime.ts`                | Shared runtime kernel (entity-machine) |
| `internal/machine-initialization.ts` | Machine input resolution seam          |
| `cluster/entity-machine.ts`          | Entity-machine adapter + persistence   |
| `cluster/persistence.ts`             | Adapter interface, types, service tag  |
| `cluster/adapters/in-memory.ts`      | In-memory persistence adapter          |
| `cluster/entity-actor-ref.ts`        | Typed entity client wrapper            |
| `cluster/to-entity.ts`               | Entity definition generator            |
| `examples/core`                      | Runnable Effect and actor patterns     |
| `examples/react`                     | React Suspense and selector example    |
| `examples/solid`                     | Solid Suspense and selector example    |
| `docs`                               | User and migration guides              |

## Lazy actors owned by a parent state

Create `ActorHost.make({ identity, spawn })` in a scoped service layer. Use `host.host(input)` in a state-scoped `.spawn` handler. Use `host.acquire(input)` from consumers. Identity uses `Object.is`. The first matching consumer supplies the spawn input. Concurrent consumers share startup. Consumer cancellation does not stop startup or the actor. The parent state scope owns the actor, and host service shutdown closes any active generation. Keep session validation in the application.

Parents can pass typed data with `host.host(input, hostInput)`. Type the second `spawn` argument to receive it. This data belongs to the host generation; consumers still call `acquire(input)`. Pass immutable values.

ActorHost starts direct `Machine.spawn` results too. A registered `host` wait is interrupted on generation close; consumers receive `ActorHostClosedError` before actor cleanup. A consumer attached to an old generation must acquire again after reentry. `host` returns `Effect<ActorRef, never, Scope>`: write `host.host(input).pipe(Effect.asVoid)` with no error policy. A typed factory failure reaches consumers through `acquire`, and the `host` wait parks until its generation closes. A factory defect or interruption ends `host` with that cause. A defect, or a typed failure with an interruption, ends the parent with a `Defect` lifecycle; a cause made only of interruptions ends the spawn, and the parent stays in its state. A `host` call on a closed host service dies with `ActorHostClosedError`; an overlapping `host` dies with `ActorHostOccupiedError`. Both host errors are exported from the package root.
