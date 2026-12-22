---
"effect-machine": minor
---

One line tests a machine against the laws that every machine must hold.

`assertLaws(machine, { layer, events, waits, check })` from the new entry `effect-machine/testing` sends generated events and waits to a live actor under a test clock. It finds:

- a handler that reads outside state, so the actor and `Machine.step` differ
- a state that a handler changed in place
- a fiber that still runs after its state was left, also a detached one
- an effect that did not start again on re-entry
- an event that was lost, arrived two times, or came from a state that was left
- a defect, an endless loop of events, and a state with no way out

Each run also shuffles the order of ready fibers, so it finds races. A failure prints a minimal script, and `run` replays it. `check` adds a rule of your own on the same runs. `runs` is the generator, for your own property tests.

The entry also exports the helpers for single paths (`simulate`, `assertPath` and the others). They stay in the main entry too.
