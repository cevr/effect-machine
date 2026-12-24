---
"effect-machine": minor
---

`effect-machine/atom` can be used in a render without a memo.

- `ActorAtom.can` returns the same Atom for equal events. It accepts `{ refresh, signal }`: an Atom that the guard also depends on, and the `AbortSignal` of the owner of the answer.
- `ActorAtom.canSync` holds a plain boolean for an event with pure guards.
- `ActorAtom.field(actor, "count")` holds one field of the state.

**Changed behaviour.** An Atom of `can` that is asked for again keeps its answer until the actor changes. Before, each call made a new Atom, so a second render asked the guard again. If a guard reads data outside the actor, pass `refresh`, an Atom that changes with that data; without it, the answer can be old.

**Types.** The event of `ActorAtom.can(event)(actor)` must have a `_tag`. A generic function with an unconstrained event type no longer compiles: constrain it with `{ readonly _tag: string }`.
