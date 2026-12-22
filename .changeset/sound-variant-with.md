---
"effect-machine": minor
---

`State.Variant.with(source, fields)` and `Event.Variant.with` now check their arguments. The types accepted any object before, so a call with a missing field compiled and built an invalid state.

- The source must be a value of the same `State` or `Event` schema. For other data, call the constructor.
- A field that the source does not have, or has with another type, is required in `fields`. A required field does not accept `undefined`.
- `fields` can name only fields of the target. An object that is spread into it can have no other keys.
- The union-level `State.with(source, fields)` checks the type of each shared field. It accepted `unknown` before.
- `State.$match` gives its handlers state values, so a handler can pass its value to `with`.
- The schema brand now depends on the schema, so states of schemas with different definitions are different types.
- Handlers of `.onAny` and `.whenAny` get a state with the brand of its schema, as other handlers do.
- `(condition ? State.A : State.B).with(source, fields)` does not compile, because TypeScript cannot call a union of generic functions. Choose between two calls instead.

Nothing changes when the machine runs. Apart from the last case and an extra key in a spread, a new type error is a source that is not a state, or a call whose types do not show that every field is there.
