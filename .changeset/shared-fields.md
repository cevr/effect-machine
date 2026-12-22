---
"effect-machine": minor
---

`State` takes the fields that every state has once.

```ts
const OrderState = State(
  { Editing: {}, Paying: { amount: Schema.Finite } },
  { shared: { orderId: Schema.String } },
);
```

This is the same schema as `...shared` in each state: values, constructors and handlers do not change. No state can miss a shared field, and the types are cheaper to check. `State(states)` is unchanged.
