---
"effect-machine": minor
---

An event that a `.spawn` effect sends now belongs to its state entry. When the entry has ended, the machine drops the event, as it does for the result of a `.task` and for a `.timeout`.

- This holds for `self.send` and for `self.client.send`, also when a host callback keeps the client after the state exited.
- An event of an earlier entry is dropped when the same state is entered again.
- If a `.spawn` sends two events and the first one leaves the state, the second one is dropped. A `.postpone` in that state cannot carry an event of its own `.spawn` to the next state.

To signal after a state ends, send from `.background`, or send from outside with the actor.

The inspector does not report a dropped event. A test that waits for the report of a late event must wait for something else.
