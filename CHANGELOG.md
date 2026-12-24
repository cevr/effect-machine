# effect-machine

## 0.34.0

### Minor Changes

- [#113](https://github.com/cevr/effect-machine/pull/113) [`aa556df`](https://github.com/cevr/effect-machine/commit/aa556dfba985e1724b7bbafca9a393d9c379274d) Thanks [@cevr](https://github.com/cevr)! - `effect-machine/atom` can be used in a render without a memo.

  - `ActorAtom.can` returns the same Atom for equal events. It accepts `{ refresh, signal }`: an Atom that the guard also depends on, and the `AbortSignal` of the owner of the answer.
  - `ActorAtom.canSync` holds a plain boolean for an event with pure guards.
  - `ActorAtom.field(actor, "count")` holds one field of the state.

  **Changed behaviour.** An Atom of `can` that is asked for again keeps its answer until the actor changes. Before, each call made a new Atom, so a second render asked the guard again. If a guard reads data outside the actor, pass `refresh`, an Atom that changes with that data; without it, the answer can be old.

  **Types.** The event of `ActorAtom.can(event)(actor)` must have a `_tag`. A generic function with an unconstrained event type no longer compiles: constrain it with `{ readonly _tag: string }`.

- [#113](https://github.com/cevr/effect-machine/pull/113) [`4d33139`](https://github.com/cevr/effect-machine/commit/4d33139fe351efb3b66c2e45e02b354dae554c78) Thanks [@cevr](https://github.com/cevr)! - `ActorHost.onOutput` gives the output of a hosted actor to its owner and keeps the final actor for its readers.

  ```ts
  host.host(input).pipe(ActorHost.onOutput((output) => self.send(Event.Paid({ output }))));
  ```

  This replaces `awaitOutput`, `catchTag("ActorStoppedError")` and `Effect.never` in each host. `isExited(lifecycle)` is a type guard for a final, stopped or defected actor.

- [#113](https://github.com/cevr/effect-machine/pull/113) [`d873446`](https://github.com/cevr/effect-machine/commit/d873446f3535b63bae360cb5ca13e58175a10e20) Thanks [@cevr](https://github.com/cevr)! - A state can run a call whose result goes to a state, with no event for the result.

  ```ts
  machine.invoke(State.Applying, applyCard, {
    onSuccess: ({ state, value }) => State.Applied.with(state, { balance: value }),
    onFailure: ({ state, error }) => State.Failed.with(state, { error }),
  });
  ```

  Before, this took a `.task`, two events and two `.on` handlers, and any code with the actor could send the two events. The handlers get the state at that time, not the state at the entry.

  `Machine.outcome(machine, applyCard, Result.succeed(20))` gives the result as an event for `Machine.step`, `Machine.explore` and `Machine.replay`. `Machine.definition` and `Machine.graph` show the results as `outcomes` and `outcome`. `.task` is unchanged.

  **Types.** `StateEffectDefinition.method` has the new value `"invoke"`. An exhaustive match on it no longer compiles until it handles that value.

- [#113](https://github.com/cevr/effect-machine/pull/113) [`986048e`](https://github.com/cevr/effect-machine/commit/986048efbb0874a9bb4c67fa33c942472b4a5e32) Thanks [@cevr](https://github.com/cevr)! - `State.serializable` declares a state that can be saved or sent as JSON.

  ```ts
  const DraftState = State.serializable({
    Editing: { text: Schema.String, since: Schema.DateFromString },
  });
  const DraftText = Schema.fromJsonString(DraftState);
  ```

  A field that does not encode to JSON does not compile. What an annotation hides from the types throws at the definition. The encoded form is the one of `State`, so old snapshots load; `NaN` and `Infinity` now survive too. `assertLaws` checks each state of such a machine with the new law `persist`. `State` is unchanged.

  **Types.** `State` is no longer accepted where a plain function is asked for. Write `definitions.map((definition) => State(definition))` in place of `definitions.map(State)`.

- [#113](https://github.com/cevr/effect-machine/pull/113) [`5e2cba9`](https://github.com/cevr/effect-machine/commit/5e2cba95698396258d2985b89716f1d578df89d0) Thanks [@cevr](https://github.com/cevr)! - `State` takes the fields that every state has once.

  ```ts
  const OrderState = State(
    { Editing: {}, Paying: { amount: Schema.Finite } },
    { shared: { orderId: Schema.String } },
  );
  ```

  This is the same schema as `...shared` in each state: values, constructors and handlers do not change. No state can miss a shared field, and the types are cheaper to check. `State(states)` is unchanged.

### Patch Changes

- [#112](https://github.com/cevr/effect-machine/pull/112) [`0815fb1`](https://github.com/cevr/effect-machine/commit/0815fb19d2622387aaa51d441e4f423624afe620) Thanks [@cevr](https://github.com/cevr)! - An actor does much less work for each event. CPU instructions, against the version before:

  - `actor.send`: 75 to 80% less, with 0, 1 or 8 subscribers and with 40 states
  - `actor.call`: 65% less
  - a state with a task: 34% less

  The API is the same. An inspector gets the same events as before, also when it joins while a guard or a handler runs.

  Traces differ when nobody inspects the actor:

  - An event has no `effect-machine.emitWithTimestamp` span. It has no `effect-machine.enterState` and `effect-machine.runSpawnEffects` spans when the new state starts nothing, and no `effect-machine.unhandled` span when no handler takes it and `onUnhandled` is `"ignore"`.
  - A start has no `effect-machine.resolveActorSystem` or `effect-machine.runtime.create` span, and no `effect-machine.actorSystem.make` span for a system that the spawn makes. The spans below them, such as `effect-machine.runtime.eventLoop`, have the span of the spawn or the start as parent.

  With an inspector, a start has these spans as before. An inspector that joins after the spawn is too late for the spans of that spawn. The spans of your handlers, tasks and spawns stay.

## 0.33.0

### Minor Changes

- [#108](https://github.com/cevr/effect-machine/pull/108) [`0a4d6de`](https://github.com/cevr/effect-machine/commit/0a4d6de3106336e0e3af5c5f70ae341c6e5c9518) Thanks [@cevr](https://github.com/cevr)! - An event that a `.spawn` effect sends now belongs to its state entry. When the entry has ended, the machine drops the event, as it does for the result of a `.task` and for a `.timeout`.

  - This holds for `self.send` and for `self.client.send`, also when a host callback keeps the client after the state exited.
  - An event of an earlier entry is dropped when the same state is entered again.
  - If a `.spawn` sends two events and the first one leaves the state, the second one is dropped. A `.postpone` in that state cannot carry an event of its own `.spawn` to the next state.

  To signal after a state ends, send from `.background`, or send from outside with the actor.

  The inspector does not report a dropped event. A test that waits for the report of a late event must wait for something else.

- [#108](https://github.com/cevr/effect-machine/pull/108) [`0a4d6de`](https://github.com/cevr/effect-machine/commit/0a4d6de3106336e0e3af5c5f70ae341c6e5c9518) Thanks [@cevr](https://github.com/cevr)! - A final state has no handlers.

  - After `.final(State.Done)`, a call that names `State.Done` does not compile: `.on`, `.when`, `.reenter`, `.reenterWhen`, `.immediate`, `.immediateWhen`, `.spawn`, `.task`, `.timeout`, `.postpone` and `.from`.
  - `.final` throws a `FinalStateError` when the state already has handlers. The types cannot see this order. Call `.final` first to get a compile error for each case.
  - The machine starts no `.spawn`, `.task` or `.timeout` on entry to a final state. Before, their synchronous part ran, and the inspector showed an effect event.
  - `Machine` has a new last type parameter with the final tags. Its default is `never`.

  A wildcard (`.onAny`, `.whenAny`) is not a handler of a final state.

- [#111](https://github.com/cevr/effect-machine/pull/111) [`07f8c1c`](https://github.com/cevr/effect-machine/commit/07f8c1c33b24fe7ba4ae92be175f3d787f5b6af9) Thanks [@cevr](https://github.com/cevr)! - One line tests a machine against the laws that every machine must hold.

  `assertLaws(machine, { layer, events, waits, check })` from the new entry `effect-machine/testing` sends generated events and waits to a live actor under a test clock. It finds:

  - a handler that reads outside state, so the actor and `Machine.step` differ
  - a state that a handler changed in place
  - a fiber that still runs after its state was left, also a detached one
  - an effect that did not start again on re-entry
  - an event that was lost, arrived two times, or came from a state that was left
  - a defect, an endless loop of events, and a state with no way out

  Each run also shuffles the order of ready fibers, so it finds races. A failure prints a minimal script, and `run` replays it. `check` adds a rule of your own on the same runs. `runs` is the generator, for your own property tests.

  The entry also exports the helpers for single paths (`simulate`, `assertPath` and the others). They stay in the main entry too.

- [#109](https://github.com/cevr/effect-machine/pull/109) [`55fec64`](https://github.com/cevr/effect-machine/commit/55fec64f2a0622617d2e7494f22cae7debfc880f) Thanks [@cevr](https://github.com/cevr)! - A machine can be used without an actor, as the model in a test.

  - `Machine.step(machine, state, event)` gives the next state, what the state did with the event (`transitioned`, `rejected`, `unhandled`, `postponed` or `stopped`), and the effects to stop and to start. It starts no fibers and reads no clock. `Machine.initialStep` does the same for the start of an actor.
  - `Machine.explore(machine, { events })` walks every state that the events can reach. It gives a shortest path to each state, and reports states that nothing reaches, events that nothing takes, and states that nothing leaves.
  - `Machine.graph(machine)` lists the states, the events that each state handles, and an edge for each handler. It runs no code of the machine, so an edge has no target.
  - `Machine.stepSync`, `Machine.initialStepSync` and `Machine.exploreSync` are plain functions and need no services. They throw when a guard or a handler returns an Effect.

  The live actor, `simulate`, `replay` and the test harness now take the same step. One thing changes for an actor: the inspector also gets a `@machine.error` for a defect in an eventless transition. `simulate` takes less than half of the CPU instructions.

- [#105](https://github.com/cevr/effect-machine/pull/105) [`aff1614`](https://github.com/cevr/effect-machine/commit/aff1614f5befdc54867363d67c4070b66867fb48) Thanks [@cevr](https://github.com/cevr)! - `State.Variant.with(source, fields)` and `Event.Variant.with` now check their arguments. The types accepted any object before, so a call with a missing field compiled and built an invalid state.

  - The source must be a value of the same `State` or `Event` schema. For other data, call the constructor.
  - A field that the source does not have, or has with another type, is required in `fields`. A required field does not accept `undefined`.
  - `fields` can name only fields of the target. An object that is spread into it can have no other keys.
  - The union-level `State.with(source, fields)` checks the type of each shared field. It accepted `unknown` before.
  - `State.$match` gives its handlers state values, so a handler can pass its value to `with`.
  - The schema brand now depends on the schema, so states of schemas with different definitions are different types.
  - Handlers of `.onAny` and `.whenAny` get a state with the brand of its schema, as other handlers do.
  - `(condition ? State.A : State.B).with(source, fields)` does not compile, because TypeScript cannot call a union of generic functions. Choose between two calls instead.

  Nothing changes when the machine runs. Apart from the last case and an extra key in a spread, a new type error is a source that is not a state, or a call whose types do not show that every field is there.

- [#110](https://github.com/cevr/effect-machine/pull/110) [`39643c5`](https://github.com/cevr/effect-machine/commit/39643c520dbca8bb17e5ddc71bf4cc6863b3a617) Thanks [@cevr](https://github.com/cevr)! - An event that no handler takes is now visible.

  - An inspector gets `@machine.unhandled` with the state, the event and the reason: `no-handler`, or `rejected` when no guard passed. A `switch` over every `InspectionEvent` type needs one more case.
  - `Machine.make({ ..., onUnhandled })` sets what a live actor does when its state has no handler for an event: `"ignore"` (the default, as before), `"warn"` to log a warning, or `"fail"` to stop with an `UnhandledEventError` defect. A guard that refuses an event does not count.
  - `Machine.audit(machine)` lists the events that no state handles and the states that are not final and have no way out. It runs no code of the machine.

### Patch Changes

- [#107](https://github.com/cevr/effect-machine/pull/107) [`628ea67`](https://github.com/cevr/effect-machine/commit/628ea67edc4cbe85d4d0f77077836de3ac8482e7) Thanks [@cevr](https://github.com/cevr)! - A machine is much cheaper to type-check: 76% fewer type instantiations than 0.32.2, on three generated machines of 40 states each. States, events, handlers and error messages keep their types.

  The type parameters of the builder methods changed. The state that a handler returns (`RS`) and the events of a task (`ES`, `EF`) are no longer parameters, and a named state or event is bound by the brand of its schema. This matters only to a call that writes the type arguments of a builder method.

## 0.32.2

### Patch Changes

- [#102](https://github.com/cevr/effect-machine/pull/102) [`7433024`](https://github.com/cevr/effect-machine/commit/7433024e98e239b13b3741348f875f92f532d8cc) Thanks [@cevr](https://github.com/cevr)! - Keep an interrupted first `actor.start` until the actor is stopped. A later `start` again returns the first start's interruption and does not run recovery or the startup again. `Effect.cached` drops an interrupted run since effect 4.0.1, so the actor now keeps the first start's exit itself.

## 0.32.1

### Patch Changes

- [#100](https://github.com/cevr/effect-machine/pull/100) [`f24a768`](https://github.com/cevr/effect-machine/commit/f24a768baaef458f28498fa8ef47f03fc5fcb1d4) Thanks [@cevr](https://github.com/cevr)! - A task's success or failure event and a `.timeout` event now belong to the state entry that started them. The actor drops such an event when that entry has ended before the event leaves the mailbox. Before this change, a task that completed (or a timer that fired) while another event left the state queued its event behind that event, and a later entry of the same state processed it: after `.reenter`, or after a round trip such as `A -> B -> A`. Handlers had to compare a lease or an entry id in the event with the state to ignore it. An entry ends on a change of state tag or on `.reenter`. A same-tag `.on` transition keeps the entry, so its task and timer events still arrive. A stale event is dropped before any hook sees it, and it is never postponed. Events that a `.spawn` handler sends with `self.send` are not owned and are delivered as before.

## 0.32.0

### Minor Changes

- [`f67cfdb`](https://github.com/cevr/effect-machine/commit/f67cfdb69cf01e63c59ae1ad53e98b57c6839d1e) Thanks [@cevr](https://github.com/cevr)! - Five fixes from a consumer audit.

  - **Breaking:** `machine.task` now requires a handler when the task needs one ([#95](https://github.com/cevr/effect-machine/issues/95)). It requires `onSuccess` unless every value that `run` succeeds with is already a machine event. It requires `onFailure` unless `run` cannot fail. A task that omitted a needed handler compiled before: it sent a non-event value as an event, or turned a typed failure into a defect. Migration: add the named handler. Or make the failure a defect with `Effect.orDie` in `run`. Or map the value to an event in `run`. Three more calls stop compiling. An options value whose type declares a needed handler optional (`onFailure?`) or `| undefined` must declare it as required. A run with error type `any` needs `onFailure`. Explicit type arguments on `task` no longer match an overload: remove them.
  - **Breaking:** `ActorHost.host` now returns `Effect<ActorRef, never, Scope>` ([#94](https://github.com/cevr/effect-machine/issues/94)). A typed factory failure reaches consumers through `acquire`, and the `host` wait parks until its own generation closes. A factory cause with a defect or an interruption still ends `host`, its typed failures made defects with their annotations kept. If that cause holds a defect, or a typed failure and an interruption, the parent ends with a `Defect` lifecycle. A cause made only of interruptions ends the spawn, and the parent stays in its state. A `host` call on a closed host service dies with `ActorHostClosedError`, and an overlapping `host` dies with `ActorHostOccupiedError`. Migration: replace `actors.host(lease).pipe(<policy>)` with `actors.host(lease)`.
  - `machine.spawn(state, handler, { name })` sets the name that `Machine.definition` reports ([#96](https://github.com/cevr/effect-machine/issues/96)). An `Effect.fn` handler or an inline arrow has no function name, so its spawn reported `undefined` before. `SpawnEffectOptions` is exported.
  - For an actor that effect-machine spawns, `ActorAtom.make`, `ActorAtom.lifecycle` and `ActorAtom.latestTransition` return the same Atom for every call with one actor ([#97](https://github.com/cevr/effect-machine/issues/97)). They read shared source Atoms for state, lifecycle and latest transition. Each source holds one actor subscription for each registry that mounts it, so render code needs no memo for `make`, `lifecycle` and `latestTransition`. `ActorAtom.can` Atoms and `Atom.withLabel` copies add no subscription. The actor ref holds the shared Atoms, so the cache adds no global root.
  - `actor.can`, `actor.client.can`, `actor.client.canSync`, `actor.sync.can` and `ActorAtom.can` answer `false` once the actor is final, stopped or defected, and run no predicate then ([#98](https://github.com/cevr/effect-machine/issues/98)). They answered from the last state before.

## 0.31.0

### Minor Changes

- [`1e2966a`](https://github.com/cevr/effect-machine/commit/1e2966a41ccc22501504979de3bf36ed67abf9d7) Thanks [@cevr](https://github.com/cevr)! - `actor.subscribe`, `actor.client.subscribe` and `self.client.subscribe` listeners now get every state written after they subscribe, each once, in write order, like the waits. A listener reads the states from the state ref's own publication, and a notification only wakes it. Before this change a supervised restart could deliver its restart state after a newer state of the new generation, a send from a listener callback could deliver the newer state to later listeners before the older one and call a listener again inside its own callback, a state whose entry crashed before its notification was never delivered, and a stop of an actor could drop the last write. Behavior changes: a listener that subscribes between a write and its notification, or inside another listener's callback, no longer gets that state (it was current when it subscribed; read `getSnapshot` for it). This includes a listener that a `.spawn` handler subscribes: it no longer gets the state that the handler runs for (0.30.0 delivered it); read the handler's `state` or `getSnapshot()` for it; a listener is not called again while its own callback runs, and gets the states its callback caused after it returns; the listeners of an actor get a write that a stop overtook before `awaitExit` completes; each `subscribe` call is its own registration, so the same function subscribed twice gets each write twice (the listeners were a set of functions before, which called it once), and each unsubscribe ends one registration. The ordering and terminal guarantees cover local actor listeners. An entity's `self.client` listener can still miss a write that the entity's deactivation overtakes, as in 0.30.0: the entity runtime does not ring its listeners at teardown.

- [`1469452`](https://github.com/cevr/effect-machine/commit/14694529b6e1f6d56252770b1d1ea1c563011426) Thanks [@cevr](https://github.com/cevr)! - `actor.waitFor`, `actor.awaitFinal` and `actor.sendAndWait` now end when the actor terminates. They fail with `ActorStoppedError` (the error `awaitOutput` already uses) when the actor stops, drains, defects, or reaches a final state, and no state from the start of the wait matched. Before this change a wait never resolved after the actor terminated without a match, so callers had to race it against `awaitExit` or a time limit. The waits now read the states from the state ref's own publication: the predicate sees the snapshot and then every later state write, each once, in write order and one call at a time, and the wait returns the first match. A brief state around the start of the wait is no longer lost, a state counts as reached once it is written (also when its entry crashes later, when a supervised restart follows, or when a stop comes before its notification), the predicate is not called again after it matches, and a predicate that sends an event cannot re-enter the wait. `sendAndWait` starts to observe before it sends, and does not send when the predicate throws on the snapshot. A predicate that throws on a later state now fails the wait with that defect instead of being ignored. A state restored by recovery now notifies `subscribe` listeners and waiters. A wait releases its listener and its subscription when it ends, also when it is interrupted at any point. The error channel of all three widens from `never` to `ActorStoppedError`: code that annotates them as `Effect<State>` must handle or declare the new error.

## 0.30.0

### Minor Changes

- [`d176baa`](https://github.com/cevr/effect-machine/commit/d176baa94f1368ebd051d8f03b14429f55d256f6) Thanks [@cevr](https://github.com/cevr)! - Add `Machine.definition(machine)`, a read-only, typed snapshot of every registration a built machine holds. Each state, in schema order, lists its transitions in the order the runtime tries them, its immediate transitions, its state-owned Effects (`spawn`, `task` and `timeout`, in start order), its postponed events, and whether it is final. The machine also lists its event tags, its `onAny`/`whenAny` transitions (tried after a state's own transitions), and its background Effects. Each entry reports the builder method and names: handler and guard function names, the task's `name`, and `$timeout:<StateTag>` for a timeout. State and event tags are the schema's literal unions. The definition reads the same indexes the runtime selects from, so it cannot drift from runtime behavior. It reports names, not handlers or targets: handlers compute targets at run time, so use `Machine.replay` to find one. Each call returns a new deeply frozen value, and later builder calls appear only in the next call. Runtime behavior, inspection events and task names do not change.

## 0.29.0

### Minor Changes

- [#90](https://github.com/cevr/effect-machine/pull/90) [`ac08b6d`](https://github.com/cevr/effect-machine/commit/ac08b6d73a44de61bf3d8f1754f560e36bf53589) Thanks [@cevr](https://github.com/cevr)! - Report contained actor failures to the Effect `ErrorReporter`s that were registered where the actor was spawned. Each runtime generation reports its complete defect cause once when it closes, including transition, spawn, task, background, and cleanup failures. Supervised restarts report each generation. A restart step that fails before a new generation exists reports with phase `restart`. This includes a restart recovery and a restart schedule that dies; an exhausted schedule does not report. A cold-start recovery that fails before the first generation runs reports with phase `recovery`, also when a stop interrupts the start. A recovery that throws instead of returning an Effect reports the same way. A schedule defect that settles together with schedule exhaustion still reports. A final output defect reports when the actor completes. Child actors report through the reporters of the handler that spawned them. Normal stops, final states, and pure interruption do not report. Each report annotates the reporting fiber with the actor ID, generation, and defect phase. The actor keeps its spawn-time reporters, so a later `start` or `stop` caller cannot replace them. Handler code inside the actor also runs with the spawn-time reporters, so `Effect.withErrorReporting` in a handler reaches them and no longer reaches reporters that were provided only around `start`. A failure that also reaches a caller boundary, such as `Effect.withErrorReporting`, an RPC server or an HTTP handler, can report again there. A reporter built with `ErrorReporter.make` skips the second report only when the defect is an object; a primitive defect or a raw reporter reports twice. A parent handler that re-raises a child failure, such as a failed child stop or a failed `self.spawn` start, reports that cause again as the parent's defect, with the same deduplication rules. A throwing reporter does not change the actor exit. Effect calls the reporters in order, so a throwing reporter can stop the reporters after it. Cluster entity runtimes report generation defects through the reporters in their allocation context. The generation of an entity report names one allocation, so it is `0` after each reactivation. Without registered reporters, behavior does not change.

## 0.28.0

### Minor Changes

- [`abafafc`](https://github.com/cevr/effect-machine/commit/abafafc617518742cbed0bf48a717347260a980c) Thanks [@cevr](https://github.com/cevr)! - Requires Effect 4.0.0. The peer range is now `>=4.0.0 <5`. The cluster and atom entries import the stable `effect/cluster`, `effect/rpc` and `effect/reactivity` paths that replaced `effect/unstable/*` in Effect 4.0.0.

## 0.27.0

### Minor Changes

- [#87](https://github.com/cevr/effect-machine/pull/87) [`9fb5d36`](https://github.com/cevr/effect-machine/commit/9fb5d360cd507ff38f6aa4908c530f89a76b2a7b) Thanks [@cevr](https://github.com/cevr)! - Allow ActorHost factories to receive typed data from the hosting parent as a second argument. Call host(request, hostInput) to bind parent input to a generation while consumers continue to call acquire(request). Existing one-argument factories keep their current behavior.

## 0.26.0

### Minor Changes

- [#85](https://github.com/cevr/effect-machine/pull/85) [`a210b82`](https://github.com/cevr/effect-machine/commit/a210b8294b0d2418393029b247808e173701bdf8) Thanks [@cevr](https://github.com/cevr)! - Add ActorHost for lazy actors owned by a parent state scope. Consumers share startup without owning cancellation or shutdown. The factory captures service dependencies, uses the first matching request input, and releases the actor on state exit or host service shutdown.

## 0.25.9

### Patch Changes

- [#83](https://github.com/cevr/effect-machine/pull/83) [`c0aea35`](https://github.com/cevr/effect-machine/commit/c0aea353459cbd01cd3ddc026b1f0203c34b1ac4) Thanks [@cevr](https://github.com/cevr)! - Release waitFor listeners when the caller cancels or the subscription recheck fails. This also applies to timed waits, awaitFinal, and sendAndWait.

## 0.25.8

### Patch Changes

- [#81](https://github.com/cevr/effect-machine/pull/81) [`d4f3dea`](https://github.com/cevr/effect-machine/commit/d4f3dea1b5a856df71f77da16e46a6915ebed6a4) Thanks [@cevr](https://github.com/cevr)! - Allow an actor to stop itself from protected supervised recovery. Wait for the supervisor to finish cleanup and report its cleanup defects to every stop caller.

  Apply the restart policy when a restarted generation fails during startup. Continue within the retry budget and complete the actor exit when that budget ends.

## 0.25.7

### Patch Changes

- [#79](https://github.com/cevr/effect-machine/pull/79) [`4d431d1`](https://github.com/cevr/effect-machine/commit/4d431d15d150405983d7730159829ac93d6bf30f) Thanks [@cevr](https://github.com/cevr)! - Stop pending actor startup before closing its runtime. Wait for recovery cleanup even when a stop caller cancels its wait. Finish shutdown owner creation and cache publication before accepting caller cancellation. Preserve terminal lifecycle during initial startup and supervised activation. Keep synchronous host sends ready when startup completes. Preserve recovery cleanup errors and prevent recovery fallbacks from swallowing self-stop.

## 0.25.6

### Patch Changes

- [#77](https://github.com/cevr/effect-machine/pull/77) [`a92ff6a`](https://github.com/cevr/effect-machine/commit/a92ff6aa670f6007eda42f4ba9278ae4dc4bb600) Thanks [@cevr](https://github.com/cevr)! - Run actor startup once across concurrent and repeated calls. Preserve terminal lifecycle when start is called after stop. Keep replacement actors registered when an earlier owner scope closes.

## 0.25.5

### Patch Changes

- [#75](https://github.com/cevr/effect-machine/pull/75) [`fec20d4`](https://github.com/cevr/effect-machine/commit/fec20d4be31b249c77cd60661a72b70b20b6f49b) Thanks [@cevr](https://github.com/cevr)! - Publish the terminal actor lifecycle before completing shutdown. Callers of stop and awaitExit now observe the same terminal result through lifecycle, without waiting for a detached observer task.

## 0.25.4

### Patch Changes

- [#73](https://github.com/cevr/effect-machine/pull/73) [`0b9f0e3`](https://github.com/cevr/effect-machine/commit/0b9f0e366deb6f301c3beb03c3d6c544d458bd09) Thanks [@cevr](https://github.com/cevr)! - Coordinate actor shutdown through one shared completion. Concurrent and repeated stops now wait for runtime, child, and scope finalizers. Cleanup defects remain visible as `ActorExit.Defect` with phase `cleanup`.

## 0.25.3

### Patch Changes

- [#71](https://github.com/cevr/effect-machine/pull/71) [`24a421b`](https://github.com/cevr/effect-machine/commit/24a421b1dc63f9f3b032ef0986a0c0fff63e6300) Thanks [@cevr](https://github.com/cevr)! - Validate deferred `Machine.deferReply` values with the event reply schema before settling `ActorRef.ask`. If state exit interrupts reply decoding, settle the waiting caller with that interruption instead of leaving it pending.

## 0.25.2

### Patch Changes

- [#69](https://github.com/cevr/effect-machine/pull/69) [`c53b0a9`](https://github.com/cevr/effect-machine/commit/c53b0a9826290737ade27a4a0860b61838baf880) Thanks [@cevr](https://github.com/cevr)! - Validate the package against Effect 4.0.0-rc.112 and the current Effect toolchain.

## 0.25.1

### Patch Changes

- [#67](https://github.com/cevr/effect-machine/pull/67) [`e183c26`](https://github.com/cevr/effect-machine/commit/e183c26bcd8f300b8959bc5cbf3008d5be3a288d) Thanks [@cevr](https://github.com/cevr)! - Wait for the old generation resources to close before a supervised actor restarts.

## 0.25.0

### Minor Changes

- [#65](https://github.com/cevr/effect-machine/pull/65) [`57c91bd`](https://github.com/cevr/effect-machine/commit/57c91bddfff345ffdc10fde89ba66836c4790c23) Thanks [@cevr](https://github.com/cevr)! - Expose a narrow synchronous client to machine-owned Effects. Bind each background resource to its actor generation.

## 0.24.6

### Patch Changes

- [#60](https://github.com/cevr/effect-machine/pull/60) [`9a3510f`](https://github.com/cevr/effect-machine/commit/9a3510f23683a884907b5f9b1b20cd161483f059) Thanks [@cevr](https://github.com/cevr)! - Allow nested actors to start before their parent spawn returns.

## 0.24.5

### Patch Changes

- [#58](https://github.com/cevr/effect-machine/pull/58) [`6c19e68`](https://github.com/cevr/effect-machine/commit/6c19e688d0766e91c7871f0ae03c67d1c505f024) Thanks [@cevr](https://github.com/cevr)! - Commit an entered state before its state Effect starts.

## 0.24.4

### Patch Changes

- [#56](https://github.com/cevr/effect-machine/pull/56) [`623b906`](https://github.com/cevr/effect-machine/commit/623b906c6e8f4f989b2f334f7f5e1fb0bbba6f1e) Thanks [@cevr](https://github.com/cevr)! - Commit synchronous client transitions before `ActorClient.send` returns and notify Actor Atom subscribers without a timer delay.

## 0.24.3

### Patch Changes

- [#53](https://github.com/cevr/effect-machine/pull/53) [`69d423c`](https://github.com/cevr/effect-machine/commit/69d423ccddce34e2ca7ca7264f32face253b9b41) Thanks [@cevr](https://github.com/cevr)! - Start state and background Effects eagerly so their synchronous setup completes before actor state becomes visible. A task that completes in its first Effect slice can now enqueue its result before a caller sends its next event. A suspending Inspector can delay this setup because inspection remains ordered and awaited.

## 0.24.2

### Patch Changes

- [#50](https://github.com/cevr/effect-machine/pull/50) [`1602aff`](https://github.com/cevr/effect-machine/commit/1602aff930c45a0baa033d2174c4468fa248640a) Thanks [@cevr](https://github.com/cevr)! - Keep actor-local inspection separate from ambient inspection when actors spawn nested actors or restart. Route task inspection through the same actor dispatcher for local, system, and cluster inspectors.

## 0.24.1

### Patch Changes

- [#48](https://github.com/cevr/effect-machine/pull/48) [`4b8523d`](https://github.com/cevr/effect-machine/commit/4b8523d2c1a8fd2d9066af389ebb720689cfbd0f) Thanks [@cevr](https://github.com/cevr)! - Ensure actors spawned through an ActorSystem use that same system for child actors and inspection.

## 0.24.0

### Minor Changes

- [#46](https://github.com/cevr/effect-machine/pull/46) [`41d00a1`](https://github.com/cevr/effect-machine/commit/41d00a1348f65d76b39a3bf57d031c3042571e5d) Thanks [@cevr](https://github.com/cevr)! - Replace the Inspector Hub with typed `inspect` spawn options and late system-wide registration through `actor.system.inspect`.

## 0.23.0

### Minor Changes

- [#44](https://github.com/cevr/effect-machine/pull/44) [`1615eea`](https://github.com/cevr/effect-machine/commit/1615eeae3a53b6d591182e8a8893282a83be4723) Thanks [@cevr](https://github.com/cevr)! - Expose the actor-owned current state and latest accepted transition refs on typed machine self references for machine-lifetime background observers.

## 0.22.0

### Minor Changes

- [#41](https://github.com/cevr/effect-machine/pull/41) [`fd317fd`](https://github.com/cevr/effect-machine/commit/fd317fd5ff3cda092e04e34eb7d98caab557c677) Thanks [@cevr](https://github.com/cevr)! - Add a dynamic Inspector hub for lazy inspection consumers.

## 0.21.0

### Minor Changes

- [#38](https://github.com/cevr/effect-machine/pull/38) [`5cf9b40`](https://github.com/cevr/effect-machine/commit/5cf9b40b5a24b15e6f4ac57a20e66f5ea8df58ca) Thanks [@cevr](https://github.com/cevr)! - Add typed ActorSystem keys, per-ID actor generation streams, and Suspense-ready Actor Atoms for named actor acquisition.

## 0.20.0

### Minor Changes

- [#34](https://github.com/cevr/effect-machine/pull/34) [`c0b6845`](https://github.com/cevr/effect-machine/commit/c0b6845555451b049dc782dce010a788d299c7b7) Thanks [@cevr](https://github.com/cevr)! - Add `.when()` transitions with Boolean or Effect predicates, reactive guard-aware `can`, a non-Effect `actor.client` facade, Effectful transition handlers with a `never` error contract, stable eventless transitions, typed machine input and output, scoped `Machine.run` composition, cluster input adapters, actor lifecycle observation, retained latest transitions, and automatic actor system cleanup after terminal exits.

  Add a Bun examples workspace with tested core, React, and Solid implementations. Add guides for Effect composition, actor topology, async work, Atom selectors, animation retention, persistence, supervision, inspection, testing, cluster entities, and XState migration.

  Make task failure handlers receive the typed Effect error. Keep defects in the actor failure and supervision path. Add named transition-operation inspection. Add actor generation to every inspection event.

## 0.19.0

### Minor Changes

- [#31](https://github.com/cevr/effect-machine/pull/31) [`a3c1e46`](https://github.com/cevr/effect-machine/commit/a3c1e4686f4fedfa56e162820c21a9af701e1647) Thanks [@cevr](https://github.com/cevr)! - Add a framework-neutral Effect Atom adapter for actors with writable selectors and custom equality support. Include working React and Solid package examples with Suspense-owned actor lifecycles, animated exits, selector performance tests, and exit-safe terminal state modeling.

## 0.18.0

### Minor Changes

- [`76fcba1`](https://github.com/cevr/effect-machine/commit/76fcba1125a100a192a0853f5a981865936ae4eb) Thanks [@cevr](https://github.com/cevr)! - Move the package to Effect 4 RC.

  Remove Effect 3 compatibility and the Slot API.

  Let task, spawn, and background handlers require native Effect services.

  Capture provided services when an actor is allocated so a later start keeps the same context.

- [`751862b`](https://github.com/cevr/effect-machine/commit/751862b928e1b9a7fe83138ad8ca03501116b7f1) Thanks [@cevr](https://github.com/cevr)! - Upgrade to effect 4.0.0-beta.102 and raise the peer floor to `>=4.0.0-beta.102`.

### Patch Changes

- [`f7ae688`](https://github.com/cevr/effect-machine/commit/f7ae688cf9988702828796fbff07754f55dbb3b9) Thanks [@cevr](https://github.com/cevr)! - Add synchronous fast paths for pure simulation and same-state actor transitions.

  Provide captured services once per actor event loop.

  Remove internal per-event trace wrappers while keeping inspector events and observation streams.

- [`5704c1a`](https://github.com/cevr/effect-machine/commit/5704c1af577c8f85888a836da6ffe03a05a1ff16) Thanks [@cevr](https://github.com/cevr)! - Construct schema-tagged errors through `.make` instead of `new`, model finite numeric schema fields with `Schema.Finite`, and route an unhandled `NoReplyError` in the cluster entity loop through `Effect.orDie`.

- [`52ec1f6`](https://github.com/cevr/effect-machine/commit/52ec1f61d357873e1b420a15527265364463499d) Thanks [@cevr](https://github.com/cevr)! - Validate slot codecs through the Effect error channel and route inspector callbacks through `Effect.try`, so schema mismatches and throwing inspectors no longer rely on `try`/`catch`.

## 0.17.1

### Patch Changes

- [`99fcb3f`](https://github.com/cevr/effect-machine/commit/99fcb3f7b2770c51b66843f9973fe6380ace812e) Thanks [@cevr](https://github.com/cevr)! - Update the Effect v4 toolchain to `effect@4.0.0-beta.64` and run tsdown through Bun so CI and local builds share Bun's package resolution.

## 0.17.0

### Minor Changes

- [`5e344f7`](https://github.com/cevr/effect-machine/commit/5e344f76b0e3b06bd28d71297b53e02739dc0a5b) Thanks [@cevr](https://github.com/cevr)! - Rename `derive` to `with` on state/event schemas. Union-level `with` accepts shared fields without casts on generic type parameters. Add `.schema` (branded) accessor to `MachineStateSchema`. Remove `.plain` — use constructors in tests instead of raw object literals. Add `Slot.of(slotsSchema, provided)` to convert `ProvideSlots` into `SlotCalls` without consumer-side casts.

### Patch Changes

- [`79a9311`](https://github.com/cevr/effect-machine/commit/79a9311e0370eaa4dbecc2d149ffa0be76039bf8) Thanks [@cevr](https://github.com/cevr)! - Modernize the repository toolchain around `@effect/tsgo`, the latest Effect beta, and type-aware oxlint.

  `effect` is now peer-only at runtime, v4 service tags use the `Context.Service` class form with `serviceNotAsClass` enabled, and the v3 mirror is validated through the same tsgo gate.

## 0.16.0

### Minor Changes

- [`d17665e`](https://github.com/cevr/effect-machine/commit/d17665e726ac10b82ac470d58539643e3624592d) Thanks [@cevr](https://github.com/cevr)! - Replace ambient Scope detection with explicit ActorScope service
  - `Machine.spawn` and `system.spawn` no longer attach cleanup finalizers to ambient `Scope.Scope`. This fixes a bug where unrelated scopes would unexpectedly tear down actors.
  - New `ActorScope` service tag — when present in context, actors attach stop finalizers to it.
  - New `Machine.scoped(effect)` helper bridges `Scope.Scope` → `ActorScope` for opt-in auto-cleanup.
  - Backport `call` improvements to v3: warning log on stopped actor, complete `ProcessEventResult` fields with `satisfies` for type safety.
  - Fix `bun test` tsconfig resolution and add `test:all` / v3 tests to gate.

- [`ec8ccd3`](https://github.com/cevr/effect-machine/commit/ec8ccd3560df0f1e7f8c2ea91086373341072c93) Thanks [@cevr](https://github.com/cevr)! - Upgrade to effect 4.0.0-beta.47, require tsgo for type checking

  **Breaking:** Minimum peer dependency is now `effect@>=4.0.0-beta.47`. The `ServiceMap` module was removed upstream — all `ServiceMap.Service` usages are now `Context.Service`.
  - Rename `ServiceMap.Service` → `Context.Service` throughout
  - Rename `Effect.services()` → `Effect.context()`
  - Switch type checker from `tsc` to `tsgo` (native Go compiler via `@typescript/native-preview`)
  - Switch Effect LSP from tsconfig plugin patch to `effect-language-service diagnostics` CLI
  - Simplify tsconfig.json for TypeScript 6 defaults

## 0.15.2

### Patch Changes

- [`0c81fd3`](https://github.com/cevr/effect-machine/commit/0c81fd3a079dc8ce34a2077c0eeaf96382d95bdb) Thanks [@cevr](https://github.com/cevr)! - fix(v3): backport reply metadata stripping from event constructor payloads

  `Event.reply(...)` constructor payload typing no longer leaks reply schema metadata into user payload arguments.

## 0.15.1

### Patch Changes

- [`612e686`](https://github.com/cevr/effect-machine/commit/612e6863cdde4c806a2c91dbc70eb34598020359) Thanks [@cevr](https://github.com/cevr)! - Fix `Event.reply(...)` constructor payload typing so reply schema metadata does not leak into user payload arguments.

  Add regressions for:
  - payload-bearing reply event constructors accepting plain payload objects
  - `ask()` with payload-bearing reply events

## 0.15.0

### Minor Changes

- [`d518ed6`](https://github.com/cevr/effect-machine/commit/d518ed648095e8916d7a935a3fe0d8b8427ffd7a) Thanks [@cevr](https://github.com/cevr)! - Cold spawn + Recovery/Durability lifecycle API (v3 backport).

  **Breaking changes:**
  - `Machine.spawn` now returns an **unstarted** actor. Call `yield* actor.start` to fork the event loop, background effects, and spawn effects. Events sent before `start()` are queued.
  - `system.spawn` auto-starts — no change needed for registry-based spawns.
  - `PersistConfig<S>` is removed. Use `Lifecycle<S, E>` instead.

  **New APIs:**
  - `ActorRef.start` — idempotent Effect that starts the actor
  - `Recovery<S>` — resolves initial state per generation during `actor.start`
  - `RecoveryContext<S>` — `{ actorId, generation, machineInitial }`
  - `Durability<S, E>` — saves state after committed transitions
  - `DurabilityCommit<S, E>` — `{ actorId, generation, previousState, nextState, event }`
  - `Lifecycle<S, E>` — `{ recovery?, durability? }`

  **Migration from `PersistConfig`:**

  ```ts
  // Before (PersistConfig)
  Machine.spawn(machine, {
    persist: {
      load: () => storage.get(key),
      save: (state) => storage.set(key, state),
      shouldSave: (state, prev) => state._tag !== prev._tag,
      onRestore: (state, { initial }) => validate(state),
    },
  });

  // After (Lifecycle)
  const actor =
    yield *
    Machine.spawn(machine, {
      lifecycle: {
        recovery: {
          // Replaces load() + onRestore() — single callback
          resolve: ({ actorId, generation, machineInitial }) =>
            storage.get(key).pipe(
              Effect.map(Option.fromNullable),
              // Do any validation/migration here
            ),
        },
        durability: {
          // Receives full commit context, not just the new state
          save: ({ actorId, generation, previousState, nextState, event }) =>
            storage.set(key, nextState),
          shouldSave: (state, prev) => state._tag !== prev._tag,
        },
      },
    });
  yield * actor.start; // NEW: explicit start required
  ```

  **Key differences from `PersistConfig`:**
  - `Recovery.resolve` merges `load()` + `onRestore()` into one callback
  - `Recovery.resolve` receives `RecoveryContext` with `actorId`, `generation` (0 = cold start, 1+ = supervision restart), and `machineInitial`
  - `Durability.save` receives `DurabilityCommit` with full transition context (previous state, next state, event, generation)
  - Recovery runs during `actor.start`, not during allocation
  - `hydrate` option overrides recovery entirely (resolve is never called)

## 0.14.0

### Minor Changes

- [`ff7fd8f`](https://github.com/cevr/effect-machine/commit/ff7fd8f6fc3505db568b432e5425f45f3474a554) Thanks [@cevr](https://github.com/cevr)! - Unified slot system redesign + local persistence + slot schemas.

  **Breaking changes (pre-1.0):**
  - `Slot.Guards` / `Slot.Effects` replaced by `Slot.define` + `Slot.fn`
  - `guards:` / `effects:` on `Machine.make` replaced by single `slots:` field
  - Slot handlers take only params — no ctx parameter. Use `yield* machine.Context` for machine state.
  - `HandlerContext.guards` / `HandlerContext.effects` replaced by `HandlerContext.slots`
  - `StateHandlerContext.effects` replaced by `StateHandlerContext.slots`
  - Removed: `SlotContext`, `GuardsDef`, `EffectsDef`, `GuardSlot`, `EffectSlot`, `GuardHandlers`, `EffectHandlers`, `HasGuardKeys`, `HasEffectKeys`
  - `SlotProvisionError.slotType` is now `"slot"` only (was `"guard" | "effect" | "slot"`)
  - `Machine.spawn` `slots` option is now `ProvideSlots<SD>` (type-checked, was `Record<string, any>`)

  **New APIs:**
  - `Slot.fn(fields, returnSchema?)` — define a slot with typed params and arbitrary return type
  - `Slot.define({ ... })` — create a slots schema from slot definitions
  - `SlotFnDef.inputSchema` / `outputSchema` — materialized schemas for runtime validation and serialization
  - `SlotsSchema.requestSchema` / `resultSchema` / `invocationSchema` — wire-format schemas for RPC and persistence
  - `slotValidation` option on `Machine.make` — runtime input/output validation (default: true)
  - `SlotCodecError` — tagged error for validation failures (raised as defect)
  - `PersistConfig<S>` — local persistence for `Machine.spawn`:
    - `load()` → hydrate from storage
    - `save(state)` → save after transitions
    - `shouldSave?(state, prev)` → filter saves
    - `onRestore?(state, { initial })` → recovery decision hook
  - `ActorSystem.spawn` now accepts `slots` and `persist` options
  - Multi-state `.spawn()` and `.task()` overloads (array of states)
  - `.task()` shorthand — omit `onSuccess` when task returns Event directly

  **Internal:**
  - `resolveActorSystem()` and `runSupervisionLoop()` extracted from `createActor`
  - `Queue.clear` replaces manual poll loop for shutdown drain
  - Plain-object return bug fixed in slot resolve (uses `Effect.isEffect`)
  - `materializeMachine` threads `_slotValidation` through copies

### Patch Changes

- [`8e8a9ce`](https://github.com/cevr/effect-machine/commit/8e8a9cefce69431e24db9c8718e53bc203b08440) Thanks [@cevr](https://github.com/cevr)! - - feat: union-level `derive` on State and Event schemas — dispatches by `_tag`, preserves specific variant subtype
  - fix: `derive` partial keys not in target variant are now silently dropped
  - fix: `.task()` `onSuccess` is now optional — omit when task returns Event directly

## 0.13.0

### Minor Changes

- [`74e3fea`](https://github.com/cevr/effect-machine/commit/74e3fea361eb4d90e759d06479b825418cc59357) Thanks [@cevr](https://github.com/cevr)! - Add actor supervision with automatic restart on defect.

  **New APIs:**
  - `Supervision.restart({ maxRestarts, within, backoff })` — Schedule-based restart policy
  - `Supervision.none` — no supervision (default, crashes are terminal)
  - `actor.awaitExit` — resolves with `ActorExit<S>` when actor terminally stops
  - `actor.watch(other)` — now returns `ActorExit<unknown>` (breaking, pre-1.0)

  **New types:**
  - `ActorExit<S>` — `Final { state }` | `Stopped` | `Defect { cause, phase }`
  - `DefectPhase` — `"transition"` | `"spawn"` | `"background"` | `"initial-spawn"`
  - `Supervision.Policy` — Schedule-based restart policy interface

  **Usage:**

  ```ts
  import { Machine, Supervision } from "effect-machine";

  const actor =
    yield *
    Machine.spawn(machine, {
      supervision: Supervision.restart({ maxRestarts: 3, within: "1 minute" }),
    });

  const exit = yield * actor.awaitExit; // ActorExit<S>
  ```

  **Breaking changes (pre-1.0):**
  - `watch()` returns `Effect<ActorExit<unknown>>` instead of `Effect<void>`
  - `SystemEvent.ActorStopped` gains `exit: ActorExit<unknown>` field
  - New `SystemEvent.ActorRestarted` variant

  **Internal:**
  - Runtime kernel split: cell-owned resources, actorScope, exitDeferred
  - Background/spawn/transition defect detection with DefectPhase tagging
  - Generation owner fiber for actorScope lifecycle
  - `Effect.runForkWith` for proper service propagation (v4)
  - `globalXInEffect` diagnostics enabled in tsconfig

## 0.12.0

### Minor Changes

- [`f26b21f`](https://github.com/cevr/effect-machine/commit/f26b21f3b3d47973f57bf7ab7aef3a97d96d7d5b) Thanks [@cevr](https://github.com/cevr)! - feat(cluster): entity persistence with snapshot and journal strategies

  Add opt-in state persistence for entity-machines across deactivation/reactivation:
  - **Snapshot strategy**: periodic background saves + deactivation finalizer. Simple, fast.
  - **Journal strategy**: inline event append on each Send/Ask RPC, replay on reactivation. Full audit trail.
  - **PersistenceAdapter** service tag with `saveSnapshot`, `loadSnapshot`, `appendEvents` (CAS), `loadEvents`
  - **InMemoryPersistenceAdapter** for testing/development
  - **PersistenceKey** = `{ entityType, entityId }` prevents cross-type collisions
  - Journal append failures defect the entity (cluster retry restarts from last snapshot)
  - Snapshot scheduler only in snapshot-only mode (prevents state/version tear in journal mode)
  - v3 backport included

  Also includes the cluster overhaul (runtime kernel, EntityActorRef, WatchState, self.reply, self.spawn).

- [`33d8a87`](https://github.com/cevr/effect-machine/commit/33d8a87f13617c771fc5b96966435a63965cd258) Thanks [@cevr](https://github.com/cevr)! - feat: add typed reply schemas for ask()
  - `Event.reply(fields, schema)` — declare reply-bearing events with schema validation
  - `Machine.reply(state, value)` — branded helper replacing duck-typed `{ state, reply }`
  - `actor.ask(event)` — infers return type from event's reply schema; non-reply events are type errors
  - Runtime validation: reply values decoded through schema; decode failure = defect
  - Entity-machine: `Ask` RPC propagates replies through cluster boundary
  - Backported to v3

## 0.11.0

### Minor Changes

- [`6bdee0c`](https://github.com/cevr/effect-machine/commit/6bdee0c8ed38ea644f6197b6a26e729673f3ac36) Thanks [@cevr](https://github.com/cevr)! - Delete monolithic persistence subsystem, add composable primitives.

  **Added:**
  - `Machine.replay(built, events, { from? })` — fold events through transition handlers to compute state. Respects postpone rules and final-state cutoff. Runs effectful handlers with stubbed self/system.
  - `actor.transitions` — PubSub-backed stream of `{ fromState, toState, event }` on every successful transition. Observational, not a durability guarantee.

  **Removed:**
  - `PersistenceAdapter`, `PersistenceAdapterTag`, `PersistenceError`, `VersionConflictError`
  - `PersistentMachine`, `PersistentActorRef`, `PersistenceConfig`
  - `createPersistentActor`, `restorePersistentActor`, `isPersistentMachine`
  - `InMemoryPersistenceAdapter`, `makeInMemoryPersistenceAdapter`
  - `Machine.persist()`, `BuiltMachine.persist()`
  - `ActorSystem.restore`, `ActorSystem.restoreMany`, `ActorSystem.restoreAll`, `ActorSystem.listPersisted`

  **Migration:** Compose persistence from primitives:
  - Snapshot: `actor.changes` → save to your store
  - Event journal: `actor.transitions` → append events
  - Restore from snapshot: `Machine.spawn(machine, { hydrate: loadedState })`
  - Restore from events: `Machine.replay(machine, events)` → `Machine.spawn(machine, { hydrate: state })`

### Patch Changes

- [`3ff2dfb`](https://github.com/cevr/effect-machine/commit/3ff2dfb421e17818fcadf1195e5e943d10ed9448) Thanks [@cevr](https://github.com/cevr)! - Fix multi-stage postpone drain in live actor event loop. Previously, postponed events were drained in a single pass — if a drained event caused a state change that made other postponed events runnable, they waited until the next mailbox event. Now loops until stable, matching simulate() and replay() behavior.

## 0.10.0

### Minor Changes

- [`921e063`](https://github.com/cevr/effect-machine/commit/921e0630cd24c51d7e189c760db2df57a2a6f239) Thanks [@cevr](https://github.com/cevr)! - OTP-inspired API redesign:
  - rename dispatch→call, add cast alias for send
  - extract sync helpers to actor.sync.\* namespace
  - add ask() for typed domain replies from handlers
  - add .timeout() for gen_statem-style state timeouts
  - add .postpone() for gen_statem-style event postpone
  - fix reply settlement (ActorStoppedError on stop/interrupt)

  Breaking: removed top-level sync methods (sendSync, stopSync, etc.), removed dispatchPromise.

- [`eee2ff4`](https://github.com/cevr/effect-machine/commit/eee2ff413c855a90e432e068ddf21efe0dc8fe68) Thanks [@cevr](https://github.com/cevr)! - Backport all v4 features to Effect v3 variant + restructure into `v3/` directory

  **Restructure:**
  - `src-v3/` → `v3/src/`, `tsconfig.v3.json` → `v3/tsconfig.json`, `tsdown.v3.config.ts` → `v3/tsdown.config.ts`
  - Added `v3/test/` with full test suite (248 tests)
  - Package exports unchanged: `effect-machine/v3`, `effect-machine/v3/cluster`

  **Features backported from v4:**
  - `call()` — serialized request-reply (OTP gen_server:call)
  - `cast()` — fire-and-forget alias for send (OTP gen_server:cast)
  - `ask()` — typed domain reply from handler's `{ state, reply }` return
  - `ActorRef.sync` namespace — replaces flat `sendSync`/`stopSync`/`snapshotSync`/`matchesSync`/`canSync`
  - `.timeout()` builder — gen_statem-style state timeouts
  - `.postpone()` builder — gen_statem-style event postpone with drain-until-stable
  - `hasReply` structural flag on `ProcessEventResult`
  - `ActorStoppedError` / `NoReplyError` error types
  - `makeInspectorEffect` / `combineInspectors` / `tracingInspector` inspection helpers
  - `actorId` threaded through all handler contexts

  **Bug fix:**
  - `State.derive()` now guards against `_tag` override in partial argument

## 0.9.0

### Minor Changes

- [`6e3497b`](https://github.com/cevr/effect-machine/commit/6e3497bfadf0e354bd6f6284d940df8a72c27e9e) Thanks [@cevr](https://github.com/cevr)! - Add `dispatch` and `dispatchPromise` to ActorRef — synchronous event processing with transition receipts.

  **`dispatch(event)`** — Effect-based. Sends event through the queue (preserving serialization) and returns `ProcessEventResult<State>` with `{ transitioned, previousState, newState, lifecycleRan, isFinal }`. OTP `gen_server:call` equivalent.

  **`dispatchPromise(event)`** — Promise-based. Same semantics as `dispatch` for use at non-Effect boundaries (React event handlers, framework hooks, tests).

  Also exports `ProcessEventResult` from the public API.

## 0.8.0

### Minor Changes

- [`675f461`](https://github.com/cevr/effect-machine/commit/675f461b259639e1c2251d9a13cd334ae17881b4) Thanks [@cevr](https://github.com/cevr)! - Add effectful inspectors, scoped `from(...)` transitions, and named task inspection events.

### Patch Changes

- [`ac8f691`](https://github.com/cevr/effect-machine/commit/ac8f69125cacf9eb3ffe0dd63f2c71af36f306d9) Thanks [@cevr](https://github.com/cevr)! - Update Effect dependency to 4.0.0-beta.35

## 0.7.2

### Patch Changes

- [`f6c5bbe`](https://github.com/cevr/effect-machine/commit/f6c5bbee39bc118544f8cd88599a23655545c74f) Thanks [@cevr](https://github.com/cevr)! - Update Effect dependency to 4.0.0-beta.26

## 0.7.1

### Patch Changes

- [`fa54c61`](https://github.com/cevr/effect-machine/commit/fa54c61db824bdd9bf77976269844fa83d73e96b) Thanks [@cevr](https://github.com/cevr)! - Update Effect dependency to 4.0.0-beta.21
  - Replace `Effect.makeSemaphore` with `Semaphore.make` (removed in beta.6)

## 0.7.0

### Minor Changes

- [`34c85b8`](https://github.com/cevr/effect-machine/commit/34c85b8191728264177f1520f2893f746d74b8e8) Thanks [@cevr](https://github.com/cevr)! - Migrate to Effect v4 (4.0.0-beta.5)
  - Default export now targets Effect v4 — v3 users should import from `effect-machine/v3`
  - Migrate src/ and test suite to v4 APIs (Effect, Schema, SubscriptionRef, ServiceMap)
  - MachineStateSchema/MachineEventSchema now use Schema.Codec for encode/decode compat
  - 213 tests passing across 19 files

## 0.6.0

### Minor Changes

- [`9d5bd6f`](https://github.com/cevr/effect-machine/commit/9d5bd6fa81b3421124732d75fca210b2bb04c57c) Thanks [@cevr](https://github.com/cevr)! - Add actor.children to expose child actors spawned via self.spawn
  - `actor.children` returns `ReadonlyMap<string, ActorRef>` of children spawned via `self.spawn`
  - State-scoped children auto-removed from map on state exit
  - Works for both regular and persistent actors

- [`9d5bd6f`](https://github.com/cevr/effect-machine/commit/9d5bd6fa81b3421124732d75fca210b2bb04c57c) Thanks [@cevr](https://github.com/cevr)! - Add observable ActorSystem with event stream and sync observation
  - `system.subscribe(fn)` — sync callback for `ActorSpawned` / `ActorStopped` events, returns unsubscribe
  - `system.actors` — sync snapshot of all registered actors (`ReadonlyMap`)
  - `system.events` — async `Stream<SystemEvent>` via PubSub (each subscriber gets own queue)
  - Works with both explicit (`ActorSystemDefault`) and implicit (`Machine.spawn`) systems
  - No events emitted during system teardown
  - Double-stop prevention: `system.stop` + scope finalizer won't emit duplicate `ActorStopped`

## 0.5.0

### Minor Changes

- [`28835c6`](https://github.com/cevr/effect-machine/commit/28835c6afa09c440093db48444adaa1ca6782aa2) Thanks [@cevr](https://github.com/cevr)! - Add observable ActorSystem and wire up actor.children for persistent actors

  **ActorSystem observation:**
  - `system.subscribe(fn)` — sync callback for `ActorSpawned` / `ActorStopped` events, returns unsubscribe
  - `system.actors` — sync snapshot of all registered actors (`ReadonlyMap`)
  - `system.events` — async `Stream<SystemEvent>` via PubSub (each subscriber gets own queue)
  - Works with both explicit (`ActorSystemDefault`) and implicit (`Machine.spawn`) systems
  - No events emitted during system teardown
  - Double-stop prevention: `system.stop` + scope finalizer won't emit duplicate `ActorStopped`

  **actor.children:**
  - Wire up `childrenMap` in persistent actors so `actor.children` reflects `self.spawn` children
  - Children auto-removed from map on scope close (state-scoped cleanup)

## 0.4.0

### Minor Changes

- [`bd3953e`](https://github.com/cevr/effect-machine/commit/bd3953eaf0f2069ec6368a9a4c74451a9ab707fc) Thanks [@cevr](https://github.com/cevr)! - Add child actor support: `self.spawn()` from handlers, `actor.system` on every ActorRef, implicit system creation for `Machine.spawn`, and automatic lifecycle coupling to state scope

## 0.3.2

### Patch Changes

- [`a16c44e`](https://github.com/cevr/effect-machine/commit/a16c44e3e0da49712d5600092ac6eee6485d5270) Thanks [@cevr](https://github.com/cevr)! - Add tsdown build step. Library now ships pre-built ESM with .d.ts declarations instead of raw TypeScript source.

## 0.3.1

### Patch Changes

- Add `stopSync` to `ActorRef` — fire-and-forget stop for sync contexts (framework cleanup hooks, event handlers).

## 0.3.0

### Minor Changes

- [`0154ac9`](https://github.com/cevr/effect-machine/commit/0154ac910aed5b8ac456ba7194b6be25f8d640d4) Thanks [@cevr](https://github.com/cevr)! - feat: DX overhaul — multi-state `.on()`, `State.derive()`, `.onAny()`, `waitFor` deadlock fix, `sendSync`, `waitFor(State.X)`, `.build()` / `BuiltMachine`
  - **Multi-state `.on()`/`.reenter()`**: Accept arrays of states — `.on([State.A, State.B], Event.X, handler)`
  - **`State.derive()`**: Construct new state from source — `State.B.derive(stateA, { extra: val })` picks overlapping fields + applies overrides
  - **`.onAny()` wildcard transitions**: Handle event from any state — `.onAny(Event.Cancel, () => State.Cancelled)`. Specific `.on()` takes priority.
  - **`waitFor` deadlock fix**: Rewrote to use sync listeners + `Deferred` instead of `SubscriptionRef.changes` stream, preventing semaphore deadlock on synchronous transitions
  - **`sendSync`**: Fire-and-forget sync send for framework integration (React/Solid hooks)
  - **`waitFor(State.X)`**: Accept state constructor/value instead of predicate — `actor.waitFor(State.Active)` and `actor.sendAndWait(event, State.Done)`
  - **`.build()` / `BuiltMachine`**: Terminal builder method — `.provide()` renamed to `.build()`, returns `BuiltMachine`. `.validate()` removed. `Machine.spawn` and `ActorSystem.spawn` accept `BuiltMachine`. No-slot machines: `.build()` with no args.

- [`365da12`](https://github.com/cevr/effect-machine/commit/365da129e6875ebd9dc2b68f8b0873aab90f42cf) Thanks [@cevr](https://github.com/cevr)! - feat: remove `Scope.Scope` from `Machine.spawn` and `system.spawn` signatures
  - **Scope-optional spawn**: `Machine.spawn` and `ActorSystem.spawn` no longer require `Scope.Scope` in `R`. Both detect scope via `Effect.serviceOption` — if present, attach cleanup finalizer; if absent, skip.
  - **Daemon forks**: Event loop, background effects, and persistence fibers use `Effect.forkDaemon` — detached from parent scope, cleaned up by `actor.stop`.
  - **System-level cleanup**: `ActorSystem` layer teardown stops all registered actors automatically. `ActorSystemDefault` is now `Layer.scoped`.
  - **Breaking**: Callers that relied on `Scope.Scope` appearing in the `R` type of spawn may need type adjustments. `Effect.scoped` wrappers around spawn are no longer required but still work (scope detection finds them).

## 0.2.4

### Patch Changes

- [`d29f2ff`](https://github.com/cevr/effect-machine/commit/d29f2ff77af15f021884227042032cf5b46e9219) Thanks [@cevr](https://github.com/cevr)! - feat: makeInspector accepts Schema constructors as type params

  `makeInspector<typeof MyState, typeof MyEvent>(cb)` now auto-extracts `.Type` from schema constructors via `ResolveType`. No need for `typeof MyState.Type` anymore.

## 0.2.3

### Patch Changes

- [`85a2854`](https://github.com/cevr/effect-machine/commit/85a285401e9643710dd965bc376112bfaa7bdf33) Thanks [@cevr](https://github.com/cevr)! - fix: use forkScoped for event loop fiber to prevent premature interruption

  Changed `Effect.fork` to `Effect.forkScoped` for the actor event loop fiber. Previously, the event loop was attached to the calling fiber's scope, meaning it would be interrupted when a transient caller completed. Now the event loop's lifetime is tied to the provided `Scope.Scope` service, allowing callers to control the actor's lifecycle explicitly.

## 0.2.2

### Patch Changes

- [`2bcb0bb`](https://github.com/cevr/effect-machine/commit/2bcb0bbbb070c8f35cc9253aee3206140b8b35ae) Thanks [@cevr](https://github.com/cevr)! - Add `AnyInspectionEvent` type alias and default generic params on `makeInspector`/`consoleInspector`/`collectingInspector` so untyped inspectors work without explicit casts.

- [`c50c3ce`](https://github.com/cevr/effect-machine/commit/c50c3ce64207e8dea38d8d40a31de56e3a5549a7) Thanks [@cevr](https://github.com/cevr)! - Fix `waitFor` race condition where a fast state transition between `get` and `changes` subscription could cause `waitFor` to hang forever. Now uses `stateRef.changes` directly which emits the current value atomically as its first element.

## 0.2.1

### Patch Changes

- [`639ee87`](https://github.com/cevr/effect-machine/commit/639ee8731f91a23b2c6be4a68a2f7b0a7cee8bee) Thanks [@cevr](https://github.com/cevr)! - Fix PersistenceAdapterTag key for deterministic key diagnostics and align language-service config.

## 0.2.0

### Minor Changes

- [`f4a8c8f`](https://github.com/cevr/effect-machine/commit/f4a8c8f56bcc2d680d1d97c86d99e5c6a42dd2f5) Thanks [@cevr](https://github.com/cevr)! - - send after stop is a no-op for actors and persistent actors
  - async persistence worker for journaling/metadata to keep event loop fast
  - snapshot schedule completion no longer stops event loop
  - serialize spawn/restore to avoid duplicate side-effects under concurrency

- [`a77f9fa`](https://github.com/cevr/effect-machine/commit/a77f9fa117be89231b1a16db62c9793caa035091) Thanks [@cevr](https://github.com/cevr)! - Add Machine.task, ActorRef wait/await helpers, and error inspection events.

- [`3172971`](https://github.com/cevr/effect-machine/commit/31729717c653969aa158dd887248912c817cbe50) Thanks [@cevr](https://github.com/cevr)! - Add Effect.fn tracing across actor, persistence, cluster, and testing flows. Fix persistent actor lifecycle (spawn/background effects, snapshot scheduler), restore-from-events behavior, duplicate spawn handling, and slot preflight errors. Update persistence docs; PersistentActorRef now carries environment R and replayTo runs in R.
