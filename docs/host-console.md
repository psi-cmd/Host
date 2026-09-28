# Host console

The Host console is an independent stdio MCP implemented in `host/` and commonly mounted as the `host` scope through `local_mcp.json`. It does not share console state with the gateway's builtin WSL tools.

Normally start a flow with `README_FIRST()`; it allocates a flow id and returns the full agent manual. Later `README_FIRST({ id })` calls compare that flow's receipt with a hash of the current effective manual: unchanged flows receive only a pinned invariant section, while each flow receives the full manual once after the manual or injected elevated catalog changes. `host_apply` still permits id-less low-level/test allocation and does not create a README receipt. The authoritative agent manual is `skills/host-console.md`; this document is the operator-level overview.

## Execution model

Each apply runs in a fresh JavaScript VM realm with a `host` global. `host.run({ on }, command)` is one-shot. `host.open({ on })` creates a live console that closes at apply cleanup unless assigned to a user key on `host.ns`.

For local operator work, `npm run host:attach -- <flow-id>` attaches an interactive Node REPL to the live Host process that owns that flow. The REPL context is server-side, so it sees the real `host` object and the same `host.ns` backing slot rather than a serialized proxy. It preserves local `let`/`const` bindings between commands, supports top-level `await`, and delegates tab completion to Node's REPL against the live objects. The provided globals are `host`, `flowId`, and `hostApply(source, { timeoutMs? })`. Direct REPL evaluation has no `host_apply` deadline; individual Host primitives still keep their own operation timeouts. `hostApply(...)` is the escape hatch for canonical apply behavior such as raw bang cells and therefore retains the normal Host apply timeout ceiling. Unretained handles created directly from the attached REPL remain alive until detach and are cleaned up then; handles stored on `host.ns` remain flow-owned.

Flows can exchange free-form model context through `host.message(targetId, text)`, and the target id does not need a current namespace in this Host process. Delivery is tied to the target flow id, not to a console: if the target apply is still running, the text is attached when that result is wrapped; otherwise it is attached to the target's next result as optional mail. Pending delivery remains one-shot and process-local, while every successfully queued mail is also appended to a persistent receive history. `host.inbox.history({ offset?, limit?, from? })` reads that history for the current flow; negative offsets count from the end and `from` optionally filters sender flow ids. A single-result history read returns the stored text in full; multi-result reads preview each message at 8,000 characters and add `truncated: true` whenever the returned text is incomplete. Old history backfilled from Host apply telemetry can also carry `truncated: true` when the original logged preview was already incomplete. The runtime intentionally does not classify message kinds or impose an evidence schema.

Persistent pull work lives under `host.task`. All task operations are currently asynchronous and must be awaited. `await host.task.submit({tag,requirement})` publishes a work unit and automatically records the submitting flow as producer provenance. `await host.task.peek({tag?,staleAfterMs?})` is a compact discovery index: it exposes exact tags and bounded text previews, can filter one tag, and separates overdue claims into `timedOut` while leaving ownership untouched. `await host.task.get(taskId)` is a side-effect-free full read for any Host flow and exposes `producerFlowId` together with the full persistent task thread/result. `await host.task.pick(taskId)` atomically binds that selected queued task to the current Host flow and returns its full authoritative requirement. `await host.task.complete(taskId,report)` stores the result, while `await host.task.message(taskId,text)` is a persistent task-scoped producer/worker thread and does not use peer mail. Claimed board rows expose the claimant flow id plus current `lastApplyAt`/active-apply telemetry. An un-awaited task Promise is not a task result; serializing it can misleadingly produce `{}`.

Profiles lock transport, shell syntax, quoting, cwd conversion, and spawn behavior as one decision. Remote machines connected through HostLink choose their own profile name; those profiles are process-wide, appear automatically in `host.profiles.list()` for every flow, and disappear on disconnect:

- `windows-bash`
- `windows-pwsh`
- `windows-pwsh-admin` (persistent console only; JavaScript `host.open({ on: "windows-pwsh-admin" })` may create/bind the console object, but privileged command execution is raw-bang-only. Bind it to `host.ns`, then execute with `! host.ns.<name> <result>` when the run record is needed; `<result>` receives status/stdout/stderr/error. Direct JS command APIs are rejected with a bang-syntax hint. If an apply deadline expires before consent, Host reports `waiting for UAC` and preserves the same flow-scoped pending console; after approval, repeat the same `host.open(...)` binding on that flow and do not issue a second UAC request)
- `wsl-<distro>`, such as `wsl-ubuntu` or `wsl-debian`

There is no default profile and no `shell` alias.

The agent-facing README keeps these common Windows/WSL choices inline so ordinary work does not require another discovery step. Advanced profile semantics are progressively disclosed through `host.profiles.doc()`, backed by `skills/host-profiles.md`; that manual covers flow-local adapters, reusable REPL protocols, SSH helpers, HostLink shell/interactive profiles, and JavaScript/Python/Wolfram bootstrap behavior.

Shell HostLink profiles are message-multiplexed: one WebSocket can carry several independent logical shell streams at once, so concurrent one-shot runs do not wait behind a retained console. Each logical shell owns its complete remote process tree; cancellation/`stream.end` tears down the POSIX process group/session or Windows Job Object rather than killing only the shell PID. Current shell clients advertise `files-v1` and `single-owner-v1`. `files-v1` exposes `read`, `readBytes`, `write`, `writeBytes`, and `patch`; file payloads use a dedicated chunked message channel rather than shell source. `single-owner-v1` makes a profile name a single remote lease: a newer replacement-aware connection permanently retires the older client, and legacy SHELL reconnects cannot displace the newer owner. Ordinary connection loss still retries. `read`/`write` are UTF-8 views over exact-byte `readBytes`/`writeBytes`. Older SHELL clients remain usable for execution and legacy `write`/`patch` lowering. Interactive HostLink profiles expose `run` and `console` directly against an already-running script realm; their request/result ids likewise permit several in-flight operations. Profile metadata reports `kind: "interactive"` and its language. Remote workspace routing is not yet exposed.

Copy/paste interactive bootstraps are served at `/host-link/exec.js?profile=<name>`, `/host-link/exec.py?profile=<name>`, and `/host-link/exec.wl?profile=<name>`. The JavaScript bootstrap dispatches independent execute messages without a link-level Promise chain. The Python bootstrap is a single `exec(...)` expression using only the standard library; it captures the paste site's globals/locals, returns a `__hostlink__` diagnostic handle, and defaults to concurrent worker threads with thread-local stdout/stderr capture. Embedded applications that require main/UI-thread execution may define `__hostlink_dispatch__(callback)` before pasting so the execution world, rather than HostLink, chooses its legal scheduler. The Wolfram bootstrap uses the generic HTTPS long-poll execution transport with four concurrent poll lanes and `URLSubmit`, captures the current `$Context`/`$ContextPath`, keeps assignments in that kernel, and preserves non-JSON symbolic results as tagged InputForm expressions instead of lowering them.

## Files and workspace

Use `host.read`, `host.readBytes`, `host.replace`, `host.write`, `host.writeBytes`, and `host.patch`. `read`/`write` are UTF-8 text views; `readBytes`/`writeBytes` preserve exact bytes. Relative paths on built-in file profiles require the flow-local `host.workspace` to be set; absolute paths describe themselves. Current HostLink SHELL clients advertise `files-v1` and move file bytes over a dedicated chunked message channel instead of embedding payloads in shell source; older SHELL clients remain compatible but expose only the legacy text write/patch lowering. Prefer absolute paths when targeting a connected profile. `host.patch` accepts complete Codex V4A patches.

Every apply-local string has synchronous `seek(patterns, { maxChars? })`, which projects literal/RegExp matches into a bounded plain string with source coordinates and context. The default budget is 12,000 characters.

## Raw cells

First-column bang cells can be interleaved with JavaScript. Payload text stays outside JavaScript string escaping:

```text
! windows-bash run result
printf '%s\n' "$(pwd)" '${literal}' `date`
! <EOF>
return { status: result.status, stdout: result.stdout };
```

The manual documents the full `run`, `console`, `write`, and `patch` grammar. `console` accepts an optional result target separate from the console target, so a persistent console can execute raw payloads without sacrificing the ordinary run record. Every full cell explicitly names a profile; persistent console targets can use apply-local identifiers or `host.ns.<identifier>`.

If an intended complete long raw cell fails only because `! <EOF>` is missing, retry the same complete cell once before chunking it. Historical failures show that an incomplete generation can truncate a raw cell even when an equal-or-larger retry succeeds; chunking is a fallback, not the default transport protocol.

## Persistent and optional capabilities

- User-assigned `host.ns.*` keys persist across applies for the same flow.
- `host.ns.console` and `host.ns.workspace` are flow runtime mounts; `host.ns.mcp` is process-wide.
- `host_mcp.json` mounts Cursor/Codex-style stdio or HTTP MCP servers on `host.ns.mcp`.
- `host.browser.launch({ engine: "camoufox" })` returns native Playwright objects; hang the session on `host.ns` to retain it.
- `host.cdp.attach` and `host.cdp.newPage` open persistent CDP WebSockets. Closing a handle does not close its Chrome tab.
- `host.desktop` is the high-level Windows computer-use layer. It deliberately hides transport detail and delegates goal-oriented click/type/key/scroll/screenshot behavior to a persistent Bun + Umbriel worker.
- `host.gui` is the low-level Windows GUI mechanism layer. Its process/window objects hold selectors and native ancestry, re-resolve on every operation, and refuse ambiguous final matches rather than caching or guessing an HWND. It exposes explicit UIA, posted-message, physical-input, PrintWindow/WGC capture, and raw `PostMessage` paths without automatic transport fallback. The Bun worker lives under `host/gui-worker/`; run `bun install` there after a fresh checkout. `HOST_BUN_BIN` can point Host at a non-PATH Bun executable.
- `host.frida.list()` and `host.frida.attach(pidOrExactName)` expose the local Frida runtime as a retained Host substrate. One-shot `eval()` handles probe lifecycle; persistent `script()` handles keep message/RPC state, and `module(name)` prebinds a Frida Module for repeated native instrumentation.
- `host.observe.image(...)` returns image content beside the JSON result.
- `host.observe.audio(...)` returns audio content beside the JSON result.
- `host.elevated` loads tracked project capabilities from `host-elevated/`; runtime data belongs under `.cache/host-elevated/`. Reload/refresh by calling `load(name, opts)` again and using the newly returned object. `remove(name)` is deprecated and non-destructive; permanent removal is intentionally a direct deletion of the corresponding `host-elevated/<name>/` directory rather than a Host API operation.

Host protocol history defaults to project-local `.cache/host-apply/history.jsonl`. It records both `README_FIRST` receipts (full/pinned plus effective manual hash) and `host_apply` rows with `readmeReceipt: current|stale|missing`, allowing behavior to be compared against the exact manual cohort. Failed apply rows also carry the same bounded plaintext `traceback` returned to the caller: it records actual Host operation progress (`ok`, `ERROR`, or `in_flight`) and stable bang referents while replacing long string arguments with `<string N chars>`. The `apis` array remains a static source index and must not be used to attribute the apply failure to one of those APIs. Set `HOST_APPLY_LOG_ENABLED=false` to disable or `HOST_APPLY_LOG_FILE` to relocate it. When the live file would exceed `HOST_APPLY_LOG_MAX_BYTES` (default 64 MiB; `0` disables rotation) it is renamed to a timestamped `history-<UTC>.jsonl` archive beside it and a new live file starts; archives are never deleted automatically, so a full audit reads the archives in name order followed by the live file.
