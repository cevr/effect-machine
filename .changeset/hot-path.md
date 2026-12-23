---
"effect-machine": patch
---

An actor does much less work for each event. CPU instructions, against the version before:

- `actor.send`: 75 to 80% less, with 0, 1 or 8 subscribers and with 40 states
- `actor.call`: 65% less
- a state with a task: 34% less

The API is the same. An inspector gets the same events as before, also when it joins while a guard or a handler runs.

Traces differ when nobody inspects the actor:

- An event has no `effect-machine.emitWithTimestamp` span. It has no `effect-machine.enterState` and `effect-machine.runSpawnEffects` spans when the new state starts nothing, and no `effect-machine.unhandled` span when no handler takes it and `onUnhandled` is `"ignore"`.
- A start has no `effect-machine.resolveActorSystem` or `effect-machine.runtime.create` span, and no `effect-machine.actorSystem.make` span for a system that the spawn makes. The spans below them, such as `effect-machine.runtime.eventLoop`, have the span of the spawn or the start as parent.

With an inspector, a start has these spans as before. An inspector that joins after the spawn is too late for the spans of that spawn. The spans of your handlers, tasks and spawns stay.
