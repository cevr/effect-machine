---
"effect-machine": minor
---

`State.serializable` declares a state that can be saved or sent as JSON.

```ts
const DraftState = State.serializable({
  Editing: { text: Schema.String, since: Schema.DateFromString },
});
const DraftText = Schema.fromJsonString(DraftState);
```

A field that does not encode to JSON does not compile. What an annotation hides from the types throws at the definition. The encoded form is the one of `State`, so old snapshots load; `NaN` and `Infinity` now survive too. `assertLaws` checks each state of such a machine with the new law `persist`. `State` is unchanged.
