---
"effect-machine": minor
---

A machine can be used without an actor, as the model in a test.

- `Machine.step(machine, state, event)` gives the next state, what the state did with the event (`transitioned`, `rejected`, `unhandled`, `postponed` or `stopped`), and the effects to stop and to start. It starts no fibers and reads no clock. `Machine.initialStep` does the same for the start of an actor.
- `Machine.explore(machine, { events })` walks every state that the events can reach. It gives a shortest path to each state, and reports states that nothing reaches, events that nothing takes, and states that nothing leaves.
- `Machine.graph(machine)` lists the states, the events that each state handles, and an edge for each handler. It runs no code of the machine, so an edge has no target.
- `Machine.stepSync`, `Machine.initialStepSync` and `Machine.exploreSync` are plain functions and need no services. They throw when a guard or a handler returns an Effect.

The live actor, `simulate`, `replay` and the test harness now take the same step. One thing changes for an actor: the inspector also gets a `@machine.error` for a defect in an eventless transition. `simulate` takes less than half of the CPU instructions.
