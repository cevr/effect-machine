---
"effect-machine": minor
---

`ActorHost.onOutput` gives the output of a hosted actor to its owner and keeps the final actor for its readers.

```ts
host.host(input).pipe(ActorHost.onOutput((output) => self.send(Event.Paid({ output }))));
```

This replaces `awaitOutput`, `catchTag("ActorStoppedError")` and `Effect.never` in each host. `isExited(lifecycle)` is a type guard for a final, stopped or defected actor.
