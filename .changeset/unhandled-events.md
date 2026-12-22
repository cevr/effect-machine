---
"effect-machine": minor
---

An event that no handler takes is now visible.

- An inspector gets `@machine.unhandled` with the state, the event and the reason: `no-handler`, or `rejected` when no guard passed. A `switch` over every `InspectionEvent` type needs one more case.
- `Machine.make({ ..., onUnhandled })` sets what a live actor does when its state has no handler for an event: `"ignore"` (the default, as before), `"warn"` to log a warning, or `"fail"` to stop with an `UnhandledEventError` defect. A guard that refuses an event does not count.
- `Machine.audit(machine)` lists the events that no state handles and the states that are not final and have no way out. It runs no code of the machine.
