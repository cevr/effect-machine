---
"effect-machine": patch
---

Keep an interrupted first `actor.start` until the actor is stopped. A later `start` again returns the first start's interruption and does not run recovery or the startup again. `Effect.cached` drops an interrupted run since effect 4.0.1, so the actor now keeps the first start's exit itself.
