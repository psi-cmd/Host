# Local Host flow attach

From the Host repository, run `npm run host:attach -- <flow-id>` (or `node host/attach.mjs <flow-id>`) for a local Node REPL inside the owning Host process. The CLI finds it through ephemeral loopback endpoints advertised under `.cache/host-attach/`.

The REPL exposes `host`, `flowId`, and `hostApply(source, { timeoutMs? })`, sharing the flow's real `host.ns`. Lexical bindings persist, top-level `await` works, and tab completion inspects live objects. Direct evaluation has no apply deadline; individual operations retain their own timeouts. Unretained REPL handles close on detach; top-level `host.ns.*` handles remain flow-owned.

Use `hostApply(...)` for ordinary apply semantics: raw bang cells, apply-scoped timers, result wrapping, and the apply timeout ceiling. Direct REPL `host.observe.*` calls report metadata in the terminal; they do not emit MCP media.
