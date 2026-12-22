---
"effect-machine": minor
---

`effect-machine/atom` can be used in a render without a memo.

- `ActorAtom.can` returns the same Atom for equal events. It accepts `{ refresh, signal }`: an Atom that the guard also depends on, and the `AbortSignal` of the owner of the answer.
- `ActorAtom.canSync` holds a plain boolean for an event with pure guards.
- `ActorAtom.field(actor, "count")` holds one field of the state.
