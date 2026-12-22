---
"effect-machine": patch
---

A machine is much cheaper to type-check: 76% fewer type instantiations than 0.32.2, on three generated machines of 40 states each. States, events, handlers and error messages keep their types.

The type parameters of the builder methods changed. The state that a handler returns (`RS`) and the events of a task (`ES`, `EF`) are no longer parameters, and a named state or event is bound by the brand of its schema. This matters only to a call that writes the type arguments of a builder method.
