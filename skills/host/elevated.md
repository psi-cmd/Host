# Host capability authoring

The README manual covers using capabilities (`list`, `doc`, `load`, reload) and when authoring is in scope. This topic is for authoring.

`remove(name)` is deprecated, deliberately does nothing, and fails with guidance instead of deleting capability files. There is no programmatic unregister operation; to permanently remove a registered capability, delete its directory under `host-elevated/` directly. For a new capability, first inspect one peer's `list()`/`doc(name)` and copy its contract shape, not implementation. Register with `await host.elevated.register({ name, summary, usageLine, doc, source })`; source is a Host-process ESM factory and bare imports resolve from the Host Node installation's `npm root -g`.

A retained elevated capability can use `background.host.current()` inside a later apply to obtain that same flow's active Host API. Use it for apply-scoped operations such as `frida.list/attach`; a factory's original `host` remains gated to its loading apply.

Elevated capabilities use `routines.*` for executable lowering of stabilized skill fragments. A routine must originate from an admitted reusable skill pattern and may hide ordering, binding, lifecycle, rollback, and invariant enforcement only after those degrees of freedom no longer carry task semantics. `skill()` decides when/why; `routines.*` performs the compiled choreography; direct methods remain mechanism-level primitives.

Tracked capability code lives under `host-elevated/<name>/`; derived runtime data belongs under ignored `.cache/host-elevated/`. Keep `usageLine` a short discovery hint and put the capability's contract in its own `doc.md`.
