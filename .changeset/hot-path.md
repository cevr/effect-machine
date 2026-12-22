---
"effect-machine": patch
---

An actor does much less work for each event. CPU instructions, against the version before:

- `actor.send`: 75 to 80% less, with 0, 1 or 8 subscribers and with 40 states
- `actor.call`: 65% less
- a state with a task: 34% less

The API is the same. One difference in traces: without an active inspector, there are no spans for the internal work of an event, such as `effect-machine.emitWithTimestamp`. The spans of your handlers, tasks and spawns stay.
