# Local Host flow attach

From the Host repository, run `npm run host:attach` to create a new flow and enter its local Node REPL. Run `npm run host:attach -- <flow-id>` to attach an existing flow. The equivalent direct command is `node host/attach.mjs [flow-id] [--pid <host-pid>]`.

The CLI discovers running Host processes through ephemeral loopback endpoints under `.cache/host-attach/`. With one matching runtime it connects automatically; with several it lists their PIDs and requires `--pid`, for example `npm run host:attach -- --pid 1234`. Host must already be running. The server allocates a fresh flow id when omitted; an explicitly supplied unknown id remains an error.

The startup banner prints the selected flow id. New flows have the ordinary Host namespace and no README receipt; they remain available after REPL detach, so reuse the printed id to reconnect. To discard the flow deliberately, call `await host.close()`. Agents continuing through MCP should call `README_FIRST({id: flowId})` before their first normal use.

The REPL exposes `host`, `flowId`, and `hostApply(source, { timeoutMs? })`, sharing the flow's real `host.ns`. Lexical bindings persist, top-level `await` works, and tab completion inspects live objects. Direct evaluation has no apply deadline; individual operations retain their own timeouts. Unretained REPL handles close on detach; top-level `host.ns.*` handles remain flow-owned.

Use `hostApply(...)` for ordinary apply semantics: raw bang cells, apply-scoped timers, result wrapping, and the apply timeout ceiling. Direct REPL `host.observe.*` calls report metadata in the terminal; they do not emit MCP media.
