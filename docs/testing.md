# Testing

Start with the laws. They need one line for each machine, and they find the paths that nobody wrote down. Add a test for one path only when the path itself is the requirement.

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

Each run has its own test clock, its own services and its own order of ready fibers. Order 0 is the order of an app. The other orders are fixed shuffles, so a race between an event and a timer is found and can be replayed.

The kit follows every fiber that a state effect starts, also a detached one. It counts a fiber as leaked when no other fiber is ready and the state was left.

The kit cannot see work outside Effect, for example a `setInterval` or a listener on a real device. Put a fake in `layer` that counts its open listeners, and read it in `check`.

## Pure transition paths

Use `simulate` for a complete event list:

```ts
const result = yield * simulate(machine, events, { input });
expect(result.states.map((state) => state._tag)).toEqual(["Idle", "Loading", "Done"]);
```

Use `createTestHarness` when each step needs an assertion. Use `assertPath`, `assertReaches`, and `assertNeverReaches` for invariant-style tests.

Simulation and replay run pure or Effectful transition handlers. They do not run tasks, state-owned Effects, background Effects, or timeouts. Their `self` operations are inert.

## Machine definition

`Machine.definition(machine)` returns a frozen snapshot of every registration the machine holds. It reads the indexes the runtime selects from, so it cannot drift from runtime behavior.

- `states`: one entry per state, in schema order, including states with no registration. Each entry has `transitions` (in the order the runtime tries them), `immediate`, `effects` (spawn, task and timeout, in start order), `postponed` and `final`.
- `events`: the event tags, in schema order.
- `anyState`: the `.onAny` / `.whenAny` transitions. The runtime tries them after the state's own transitions for the same event.
- `background`: the machine-lifetime Effects.

Each entry reports the builder method and names: `handlerName` and `guardName` come from the function `name`, a task reports `options.name`, a spawn reports `options.name` or else the handler's function `name`, and a timeout reports `$timeout:<StateTag>`. An anonymous function reports `undefined`. An `Effect.fn` result is also anonymous: its span name is not a function name. Give an `Effect.fn` spawn handler a name with the third argument:

```ts
machine.spawn(State.Paying, Effect.fn("Checkout.watchTerminal")(watchTerminal), {
  name: "watchTerminal",
});
```

When a test must identify a transition handler, use a function declaration, or a plain function or arrow assigned to a `const`.

The definition reports registrations, not targets. Handlers compute targets at run time. Use `Machine.replay` from a state to find the target of a transition.

Use it for a coverage test of state-owned event transitions: every registered state and event pair has a case, and every case names a registration. Check `anyState`, `immediate` and `effects` the same way when the test must cover them.

```ts
// One case per state/event pair: the events to replay from that state.
const cases = {
  "Idle/Start": [MyEvent.Start],
  "Loading/Done": [MyEvent.Done],
};

const registered = Machine.definition(machine).states.flatMap((state) =>
  state.transitions.map((transition) => `${state.tag}/${transition.event}`),
);
expect([...new Set(registered)].sort()).toStrictEqual(Object.keys(cases).sort());
```

Call it again after more builder calls. A snapshot does not change.

## Runtime behavior

Spawn a real actor when a test covers services, tasks, child actors, persistence, supervision, inspection, or cleanup.

Provide test services through Effect:

```ts
it.scopedLive("loads the order", () => program.pipe(Effect.provide(OrderRepositoryTest)));
```

Use `TestClock` for timeouts and schedules. Use `Deferred`, `Latch`, `Queue`, `Ref`, or a test service hook for concurrent ordering. Do not use an arbitrary sleep to guess that work has started.

## UI performance

Test the public rendering behavior:

- Count component renders in React.
- Count selected reactive computations in Solid.
- Change one field at a time.
- Assert that unrelated selections do not update.
- Assert that the changed selection updates once.

The repository runs these checks in both browser example packages.
