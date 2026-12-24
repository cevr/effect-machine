---
"effect-machine": minor
---

A state can run a call whose result goes to a state, with no event for the result.

```ts
machine.invoke(State.Applying, applyCard, {
  onSuccess: ({ state, value }) => State.Applied.with(state, { balance: value }),
  onFailure: ({ state, error }) => State.Failed.with(state, { error }),
});
```

Before, this took a `.task`, two events and two `.on` handlers, and any code with the actor could send the two events. The handlers get the state at that time, not the state at the entry.

`Machine.outcome(machine, applyCard, Result.succeed(20))` gives the result as an event for `Machine.step`, `Machine.explore` and `Machine.replay`. `Machine.definition` and `Machine.graph` show the results as `outcomes` and `outcome`. `.task` is unchanged.

**Types.** `StateEffectDefinition.method` has the new value `"invoke"`. An exhaustive match on it no longer compiles until it handles that value.
