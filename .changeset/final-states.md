---
"effect-machine": minor
---

A final state has no handlers.

- After `.final(State.Done)`, a call that names `State.Done` does not compile: `.on`, `.when`, `.reenter`, `.reenterWhen`, `.immediate`, `.immediateWhen`, `.spawn`, `.task`, `.timeout`, `.postpone` and `.from`.
- `.final` throws a `FinalStateError` when the state already has handlers. The types cannot see this order. Call `.final` first to get a compile error for each case.
- The machine starts no `.spawn`, `.task` or `.timeout` on entry to a final state. Before, their synchronous part ran, and the inspector showed an effect event.
- `Machine` has a new last type parameter with the final tags. Its default is `never`.

A wildcard (`.onAny`, `.whenAny`) is not a handler of a final state.
