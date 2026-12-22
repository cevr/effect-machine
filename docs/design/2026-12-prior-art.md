# Prior art and decisions, December 2026

This page compares `effect-machine` 0.32.2 with two other libraries, and gives one decision for each of the 19 proposals of the December review.

**Sources that were read**

| Name here     | Repository                                                                                                             | Commit                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Typeonce      | [`typeonce-dev/effect-machine`](https://github.com/typeonce-dev/effect-machine), npm `@typeonce/effect-machine` 0.48.0 | `5f941f3303d8a71b4e44654dcd1ff42da2b63d84` (29 Nov 2026) |
| XState 5      | [`statelyai/xstate`](https://github.com/statelyai/xstate), tag `xstate@5.33.5` (npm `latest`)                          | `54e82ec4a5ce8a593482af3706b6e954e6e9320a`               |
| XState 6 beta | the same repository, main branch, `6.0.0-beta.14`                                                                      | `d67f5d42a2c90cef44149001ad1183a530e9f4b0`               |

**Which Typeonce library.** Sandro Maglione publishes as `SandroMaglione` and as `typeonce-dev`. These repositories are about state machines:

- `typeonce-dev/effect-machine`: schema-first state machines and statecharts for Effect. 296 stars, with its own package, tests and type benchmark. This is the one compared here.
- `typeonce-dev/effect-xstate`: connects XState actors to Effect Atom. 2 stars. It has no machine of its own.
- `SandroMaglione/getting-started-xstate-and-effect` and `typeonce-dev/xstate-complete-getting-started-guide`: courses.
- `SandroMaglione/dart-state-chart`: a Dart library. `SandroMaglione/xstate`: a fork.

## Decisions

"Sites" are calls in Bite's Vitrine, from the review's count of its 24 machines. "Breaks" means that correct code of today must change.

|   # | Proposal                              | Typeonce                                                                                  | XState 5                                                                 | Decision                                                     | Breaks                                                   |                 Sites | Codemod |
| --: | ------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------ | -------------------------------------------------------- | --------------------: | ------- |
|   1 | Sound `Variant.with`                  | No copy helper. A transition builds the whole value of its target; the compiler checks it | One `context` for all states; `assign` takes a partial                   | **Keep the DX**, make the types true                         | Calls that were wrong, and `(c ? A : B).with(…)`         |                 1,110 | No      |
|   2 | Cheaper builder types                 | One nested object instead of a chain; a budget per type benchmark                         | One config object                                                        | **Keep the DX** (the chain)                                  | No                                                       |                 1,490 | No      |
|   3 | `.spawn` signals end with their state | Yes, for results of an invocation: each carries the generation of its state entry         | Only by invocation id; no generation check found                         | **Keep the DX**, change the meaning                          | A `.spawn` that signals on purpose after its state ended |                    74 | No      |
|   4 | Final means final                     | By construction: a final node accepts no handlers                                         | By convention: `type: 'final'` accepts any config                        | **Keep the DX** (`.final`), reject handlers                  | Only handlers that cannot run usefully                   |                    25 | No      |
|   5 | Serializable state                    | Checked when a snapshot is encoded, through the schema's JSON codec                       | `JSON.stringify`, no check of context                                    | **Add** an opt-in schema constructor                         | No                                                       |                     0 | No      |
|   6 | Pure step                             | `Machine.plan` and `toStep`; every transition is synchronous                              | `transition()` returns the snapshot and the actions                      | **Add** `Machine.step` (an Effect) and `stepSync`            | No                                                       |                     0 | No      |
|   7 | Unhandled events                      | Static: `events.noHandler` is an error of `analyze`                                       | Nothing in 5; `onUnhandledEvent` in 6 beta                               | **Add** both: a static audit and an inspection event         | No                                                       |                     0 | No      |
|   8 | Laws for a user's machine             | `MachineTest.check` returns a report with one named law per finding                       | Nothing for users                                                        | **Add**, as a report and not as an assertion                 | No                                                       |                     0 | No      |
|   9 | Generated event sequences             | `MachineTest.scenarios` on `effect/Arbitrary`                                             | `createTestModel` walks paths of given events; fast-check only in 6 beta | **Add**, on `effect/Arbitrary`                               | No                                                       |                     0 | No      |
|  10 | Fewer allocations per event           | A compiled plan per state; a runtime and heap benchmark                                   | Not a goal of the code read                                              | **Keep the DX**, change the runtime                          | No                                                       |                     0 | No      |
|  11 | Task goes to a state                  | `onDone: { target, data }` on the invocation; separate `internalEvents`                   | `onDone: { target }` on the invocation                                   | **Change the DX**, by addition                               | No                                                       | 120 tasks, 241 events | No      |
|  12 | `it.prop` for Bun tests               | Uses `@effect/vitest`                                                                     | None                                                                     | **Add** in `effect-bun-test`, same shape as `@effect/vitest` | No                                                       |                     0 | No      |
|  13 | Better Atom bindings                  | `can`, `select`, `matches` return the same atom for the same bridge                       | `useSelector` with a comparison function                                 | **Add** memoized `can`, `canSync`, `field`                   | No                                                       |               2 files | No      |
|  14 | Graph and exploration                 | Targets are data, so the graph is complete without running code                           | The same, and `@xstate/graph` walks it                                   | **Add** `Machine.graph` and `Machine.explore`; no `to`       | No                                                       |                     0 | No      |
|  15 | Keyed effect slots                    | None; one invocation per id in a state                                                    | None; `spawnChild` and `stopChild` by id                                 | **Add last**, two policies only                              | No                                                       |         17 `.reenter` | No      |
|  16 | Shared fields                         | `root` fields, replaced with `update: { root }`                                           | One `context`                                                            | **Change the DX**, by addition                               | No                                                       |     304 of 399 states | No      |
|  17 | Host helpers                          | A machine belongs to a `Scope`; `ref.join` gives the output                               | `waitFor`, `toPromise`                                                   | **Add** two helpers                                          | No                                                       |              15 hosts | No      |
|  18 | Interleavings                         | Runtime command models, no history check                                                  | Nothing in 5; scheduler and linearizability in 6 beta                    | **Add after 6 and 8**                                        | No                                                       |                     0 | No      |
|  19 | Bite cleanup                          | -                                                                                         | -                                                                        | Work in Bite, after 1 and 7 ship                             | -                                                        |             17 events | No      |

No decision breaks correct code at more than 20 call sites, so no codemod is needed. The three DX changes (11, 14, 16) are new forms next to the old ones. The old forms stay.

## Where the other design is better, and what we take

**Targets as data (11, 14, 16).** In both libraries a transition names its target, and a function only computes the data. That gives the graph, the reachability check and the drawing for free. Our handlers are functions that return a state, so nobody can list the targets without running them.

We do not switch. The function form is shorter for the common case, and a switch would rewrite about 1,400 handlers in Bite. `Machine.graph` lists an edge for each handler without its target, and `Machine.explore` finds the targets by running the step.

We first planned an optional `{ to: State.Paying }` on a handler. We dropped it when we built the graph: the types can check that a result is one of the stated targets, but not that every stated target occurs, so the graph could show edges that do not exist. The walk gives the real edges.

**Shared data has one owner (16).** Typeonce keeps shared fields on the root state. XState keeps them in `context`. We copy them into every state, and 304 of Bite's 399 states do that by hand.

**A report, not an assertion (7, 8).** `MachineTest.check` returns findings as data, each with the name of its law and the events that replay it. It also says if the exploration was complete or stopped at a limit. A test then asserts `report.ok`. We take this shape.

**Work as data (6).** The step functions of both libraries also return the work to start and stop. `Machine.step` does the same: `start` and `stop` name each spawn, task and timeout.

## Where we stay different

**Effects in transitions (6).** Both libraries forbid them. We allow them, and 19 of Bite's 24 machines use them. A ban would be a rewrite of those machines by hand, because an effect in a guard has to become a task and an event. `Machine.step` therefore returns an Effect, and all 24 machines can use it. We first planned to refuse those machines at compile time, but the types cannot tell: `R` joins the needs of transitions and state effects, and a handler that returns `Effect<State>` adds nothing to `R`. `Machine.stepSync` is the plain function; it throws when a guard or a handler returns an Effect.

**A chain, not one object (2).** The nested object of Typeonce checks a whole machine in one expression. Our chain checks one call at a time, so an error is on the line that caused it. The cost of the chain is repeated work in the builder's types, and proposal 2 removes that work.

**No statechart features.** Compound states, parallel states and history are not in the 19 proposals, and no Bite machine needs them. Child actors do that work.

## Notes for each proposal

1. **Sound `with`.** The copy helper is worth its place: it is the most used call in Bite. Only its types were wrong. The source must be a value of the same schema. A field must come from the source with the right type, or be given. A required field given as `undefined` is an error too. XState has the same hole that we close: `assign` accepts `undefined` for a required context field unless `exactOptionalPropertyTypes` is on. The cost of this check is that `with` is a generic function, and TypeScript cannot call a choice of two generic functions: `(c ? State.A : State.B).with(…)` must become two calls (2 sites in Bite, and 2 in its tests).
2. **Builder types.** Typeonce keeps a budget of instantiations for each type benchmark and never gates on time, because the count does not depend on the host. `bench:types` follows that. The full removal of the schema definitions from `Machine` is a type-level change with no call-site change.
3. **`.spawn` signals.** Typeonce tags every result of an invocation with the generation of the state entry, and has tests for a queued result behind a re-entry. We do this for tasks and timeouts; the change extends it to `self.send` and `self.client.send` in `.spawn`. Work that must signal after the state ends belongs in `.background`.
4. **Final states.** Typeonce accepts only `schema`, `type`, `output` and `annotations` on a final node. We cannot see a later `.final` when the type of an earlier `.on` is checked. So a handler after `.final` is a type error, and a handler before it is an error when the machine is built. A `final` list in `Machine.make` would let the types see every case; it is worth a change only if real code hits the order problem.
5. **Serializable state.** Typeonce checks at run time, when a snapshot is encoded. A compile-time check is stronger, but Bite's states hold leases and abort signals, so it must be opt-in. The run plan has no unit for this proposal yet.
6. **Pure step.** See above. The actor, `simulate`, `replay` and the test harness take the same step, so the step cannot drift from the actor. A property test compares both.
7. **Unhandled events.** Typeonce reports an event with no handler as an error, and does not report one that only some states ignore. We follow that: 93% of Bite's state and event pairs have no handler, and most of them are meant. The run-time event is for the inspector, as in the XState 6 beta. `onUnhandled` is an option of `Machine.make`, not of the spawn, because it says how strict the machine is and must hold for each host. An event that a guard refused is reported with another reason and never stops the actor: the machine did answer.
8. **Laws.** Typeonce also runs one list of scenarios against each host of a machine, and compares the results. We take that for the local actor, the cluster entity and `Machine.step`.
9. **Generated sequences.** Use `effect/Arbitrary`, not `fast-check`: every `effect` version of our peer range has it, so there is no new dependency. XState's `createTestModel` refuses a machine with invocations or delays, which is most real machines. Ours must support a test clock from the start.
10. **Allocations.** `bench:allocations` counts bytes per operation without noise from the host. Use it as the score.
11. **Tasks that go to a state.** `onSuccess` and `onFailure` may return a state as well as an event. Outside code then has no event to forge. A separate protocol for internal events (as in Typeonce) is worth adding only if `.spawn` still needs private events after that.
12. **`it.prop`.** Copy the signature of `@effect/vitest`, so that a test can move between the two runners.
13. **Atoms.** Typeonce returns the same atom for repeated calls with the same bridge, which removes the reason for Bite's lint rule. Neither library has a `refresh` or an abort option on `can`. Add those only if Bite's wrapper cannot be deleted without them.
14. **Graph and exploration.** See above. `explore` compares with `getShortestPaths` of XState so: both walk breadth first over events that the caller gives, and both give a shortest path to each state. XState makes the identity of a state from a JSON string; we compare by structure, or by a `key`. XState stops with an error at its traversal limit; Typeonce returns "bounded" with the reason, and we take that. XState gives the paths and the map of transitions. We also report the states that nothing reaches, the events that nothing takes and the states that nothing leaves.
15. **Slots.** Neither library has them, so there is no proven design to copy. Start with `switch` and `drop`, and only with a real Bite machine as the first user. `queue` waits for a need.
16. **Shared fields.** The states keep their flat shape (`state.order`), so handlers do not change. `with` copies shared fields already, so a transition gives only the fields of its target. A machine moves by an edit of its type file.
17. **Host helpers.** Export the terminal check, and one function that hosts a child until it is final.
18. **Interleavings.** The XState 6 beta checks concurrent histories against `transition()`. The same check needs our `Machine.step` first.
19. **Bite cleanup.** The compiler lists the wrong `with` calls once proposal 1 is installed; the audit of proposal 7 lists the dead events.
