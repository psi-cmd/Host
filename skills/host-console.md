# Host console

`README_FIRST()` bootstraps one Host flow and returns its flow id plus this manual. Call it once before the first normal Host use of that flow, then reuse that exact id directly with later `host_apply` calls. A tool-result continuation or another `host_apply` is not a reason to call `README_FIRST` again. Call it again only when a handoff/subtask contract or Host explicitly requires re-orientation; if the effective manual is unchanged, an explicit repeat returns only the pinned invariants, while a changed manual/catalog returns the full manual.

`host_apply({ edit, id?, timeout? })` evaluates fresh JavaScript with `host` and `console` in scope. Omitting `id` is a low-level/test allocation path that creates a separate flow and no README receipt. Do not call `GET_FUNCTION_SCHEMA` for this mount.

## Pinned invariants

- Reuse the returned flow id, also exposed as read-only `host.id`; `host.ns` and the workspace are flow-local.
- Each apply is fresh JavaScript. Retain live handles directly on top-level `host.ns.*`; unretained handles close at cleanup.
- Every launch needs an explicit `on` profile. `host.run` is one-shot; retain a console for process state.
- Admin commands require raw bang console cells. Reuse a pending UAC request on the same flow.
- Raw cells start in column 1 and end with `! <EOF>`. Prefer raw `patch`/`write` for source edits; do not base64-wrap source to avoid quoting.
- Await asynchronous APIs, including every `host.task.*` call. Use `code` and `traceback` to diagnose failures.
- Bound large output with `.seek(...)`; emit media through `host.observe.*`.
- Consult the full manual for detailed contracts, `host.profiles.doc()` for advanced profiles, and `host.elevated.doc(name)` for a capability.

## Flow and namespace

Every apply result carries the flow `id`, including failures. A flow identifies a namespace/trajectory, not a console.

The sandbox is `{ host, console }`; there is no direct `fs` or `fetch`. `setTimeout`/`clearTimeout` are apply-scoped: awaited timers work normally, while pending timers are cancelled when the apply ends. Put retained live handles directly on a top-level user key such as `host.ns.dev`; nesting a handle inside another object does not retain it. Reserved keys must not be overwritten:

- `host.ns.console` — this flow's default persistent console.
- `host.ns.workspace` — alias of `host.workspace`.
- `host.ns.mcp` — configured process-wide MCP clients.

A console exposes readonly profile metadata, accumulated `output`, `lastResult`, and `read() -> { text, truncated }`, which drains unread output. `lastResult` preserves the most recent terminal run record even when its originating apply already timed out. Runs on one console are queued. `close()` drops that console; `await host.close()` drops this flow's user namespace, workspace, retained handles, and local profiles.

## Messaging and Self

`host.message(targetId, text)` queues peer mail and returns `{from,to,queued:true}`, even if the target has no current namespace in this process. Delivery is once, in queue order, through the receiving apply's `mail:[{from,text}]`. Delivery state is process-local; every successfully queued message is also appended to persistent receive history.

`host.inbox.history({offset?,limit?,from?})` defaults to `offset:-10, limit:10`; negative offsets count from the end, and `from` accepts one sender id or an array. One-result reads return stored text in full; multi-result reads preview each message at 8,000 characters and mark incomplete text with `truncated:true`, including already-incomplete old backfill.

`host.inbox.onMailAfterApplyOnce(callback|null)` arms one one-shot post-apply mail hook for this flow; `onMailAfterApply(...)` remains a compatibility alias. It fires after the current apply has ended when queued mail is available, without consuming that mail. Later `host_apply` calls without mail leave it armed. If a later apply actually claims queued mail for this flow, that consumption cancels the hook and the consuming apply result carries a warning.

`host.inbox.onMail(callback|null)` installs/cancels one process-local persistent mail listener for this flow. It survives later mail claims and receives `{pending,sequence,senders}` whenever new queued mail becomes observable while the flow has no active apply. `host.inbox.pendingCount({from?})` can count all queued mail or only mail from selected sender flow ids.

`host.self` identifies this flow's bound agent receiver: `{id,provider,activeReceive}`. The provider's elevated adapter registers with `host._bindSelf({provider,activeReceive})`; `activeReceive` supplies `add(flowId)`, `remove(flowId)`, and `list()`. Until a receiver is bound, accessing `host.self.activeReceive` throws `HOST_SELF_ACTIVE_RECEIVE_UNAVAILABLE`. ChatGPT Self binds automatically when requested; other providers must supply their own wake implementation. Host persistently owns the Self binding (`.cache/self-bindings.json`): the provider, provider-specific wake target, and incoming sender allowlist survive Host restart. Startup restores the selected provider callback. A deliberate provider change requires the new adapter's explicit `self({ ...target })` call; it transfers ownership without changing `host.id`, peer mail addresses, or sender allowlist. ChatGPT managed child Conversations lacking Self retain adapter-specific mail recovery.

## Tasks

All `host.task.*` operations are asynchronous: await them before using or serializing their results. `JSON.stringify` of an un-awaited Promise produces `{}`.

- `submit({tag,requirement})` publishes one persistent work unit and records the submitting `host.id` as `producerFlowId`. Host owns its generated id, timestamps, claimant, report, and task-thread messages.
- `peek({tag?,staleAfterMs?})` returns a compact index partitioned into `queued`, `active`, `timedOut`, and `completed`. Tags and tag filtering are exact; requirement/report previews expose original character counts and truncation. Claimed rows show worker flow id and latest Host apply activity. Full requirement/thread text and producer identity are omitted.
- `pick(taskId)` atomically claims for the current flow and returns the authoritative full task text after success.
- `complete(taskId, report)` closes the task with the worker report.
- `message(taskId,text)` exchanges task-scoped context between producer and claimant.
- `get(taskId)` is a side-effect-free full read available to any flow, including `producerFlowId`, thread, and result; it does not claim the task.

Picking starts the activity clock without creating a parent/child relation. `timedOut` is observational: Host never automatically releases or reassigns a claim. The default stale threshold is 30 minutes (`HOST_TASK_STALE_MS`). An active Host apply suppresses timeout classification; otherwise the clock uses the later of `pickedAt` and the claimant's `lastApplyAt`.

## Local flow attach

From the Host repository, run `npm run host:attach -- <flow-id>` (or `node host/attach.mjs <flow-id>`) for a local Node REPL inside the owning Host process. The CLI finds it through ephemeral loopback endpoints advertised under `.cache/host-attach/`.

The REPL exposes `host`, `flowId`, and `hostApply(source, { timeoutMs? })`, sharing the flow's real `host.ns`. Lexical bindings persist, top-level `await` works, and tab completion inspects live objects. Direct evaluation has no apply deadline; individual operations retain their own timeouts. Unretained REPL handles close on detach; top-level `host.ns.*` handles remain flow-owned.

Use `hostApply(...)` for ordinary apply semantics: raw bang cells, apply-scoped timers, result wrapping, and the apply timeout ceiling. Direct REPL `host.observe.*` calls report metadata in the terminal; they do not emit MCP media.

## Profiles and execution

A profile is the execution adapter selected by `on`. For ordinary work, choose among these built-ins without consulting another manual:

- `windows-bash` — native Git Bash; prefer for ordinary Windows repository/CLI work when Bash syntax is convenient.
- `windows-pwsh` — native PowerShell 7; prefer for Windows-native administration and PowerShell syntax.
- `windows-pwsh-admin` — elevated PowerShell 7; console-only and privileged command execution is raw-bang-only. See the admin example under Raw bang cells.
- `wsl-<distro>`, e.g. `wsl-ubuntu` — Bash inside that Linux guest; use it when command/filesystem semantics should belong to WSL rather than Windows.

There is no default profile and no `shell` alias. Built-ins lock syntax, quoting, cwd conversion, and launcher; select them with `on` rather than transport overrides. `host.profiles.list()` discovers built-ins, connected HostLink execution worlds, and flow-local registrations; `host.profiles.get(name)` inspects one entry. Profiles can also represent live browser, Python application, or Wolfram execution worlds. HostLink transport permits independent logical operations to remain in flight concurrently; any serialization belongs to the target execution world or a particular logical console, not to the link itself. Before creating adapters, using HostLink bootstraps, using SSH/profile protocol helpers, or relying on advanced lifecycle/capability semantics, call `host.profiles.doc()` for the expanded profile manual.

Flow-local profiles survive later applies with the same id and disappear with `host.close()` / runtime teardown. HostLink-connected machines are process-wide profiles instead: the remote machine chooses its profile name, it appears automatically in every flow's `host.profiles.list()` while connected, and it disappears when that connection closes.

`host.run({ on, cwd?, timeoutMs?, maxOutputChars? }, line)` starts a fresh process each time; its `cd` does not affect later calls. Chain dependent commands in one payload, use a workspace, or keep a console. Independent runs may use `Promise.all`. Run records contain `status` plus a serialized JavaScript `error`: normal process exits, including nonzero statuses, have `error: null`; timeouts have `error.name === "TimeoutError"` and `error.code === "HOST_COMMAND_TIMEOUT"`; spawn, stream, and capture failures retain their JavaScript error name and available system fields. One-shot output may be a tail; inspect `stdoutTruncated`, `stderrTruncated`, or `outputTruncated` and raise `maxOutputChars` when needed.

`timeout` on `host_apply` is only the apply execution deadline and does not cancel an in-flight console command. Pending admin startup is also preserved; see Raw bang cells for UAC recovery. If a child itself must stop by a deadline, use an OS-level timeout or leave work on a retained console and poll later. A lone `exit` closes a persistent console; use a child such as `bash -c "exit 7"` when only its status matters.

## Failures

A failed apply returns a stable `code` (and `details` when present) beside `error`; branch on the code, not message text.

A failed `host_apply` returns a bounded plaintext `traceback` showing which Host operations actually completed, failed, or remained in flight. Use that trace for failure attribution: the history row's `apis` field is only a static source index and does not identify the failing API. Long string arguments are represented as `<string N chars>` instead of replayed. Bang constructs use stable referents such as `bang[2]@L37`, including syntax failures before execution.

## Large strings

Every string produced inside an apply has synchronous `seek(patterns, { maxChars? })`. Use it instead of returning a whole large file, log, command output, HTML, or JSON value. `patterns` is a non-empty string/RegExp or mixed array; `maxChars` defaults to 12,000 and may be 256–100,000. The result is bounded plain text with merged line context, original UTF-16 offsets and line numbers, plus partial-miss markers. It preserves the first complete match for each matching query when the budget permits. Narrow queries or raise the budget if those first matches cannot fit; when location is already known, use ordinary `indexOf` / `exec` / `slice` instead of inventing unsupported window options.

## Raw bang cells

First-column bang cells keep commands, file bodies, and V4A patches outside JavaScript string escaping and may be interleaved with ordinary JS. Full forms are:

~~~text
! <profile> run [<target>]
! <profile> console <console-target> [<result-target>]
! <profile> write <path including spaces>
! <profile> patch
~~~

Unbound `run`/`console` cells return status/stdout/stderr/error summaries in top-level `unboundResults`. Each cell's stdout+stderr shares 8,000 characters, all unbound cells share 16,000 per apply, and oversized streams are middle-clipped. Bind a result target when later JavaScript needs the full record.

A plain target is apply-local; `host.ns.<identifier>` can persist. `run` assigns its full record to the optional target. `console` binds the console object and optionally assigns the command's full record to a separate, different result target. For example:

~~~text
! windows-pwsh run r
$x = Get-ChildItem 'C:\Program Files'
$x | Select-Object -First 3
! <EOF>
console.log(r.stdout);
~~~

A full `console` header creates a missing target with `host.open({ on })`, then runs the payload; an existing target must be a Host console on the same profile. `! <target>` reuses an existing console. For persistent `host.ns.*` consoles, `! <target> <result-target>` is the compact reuse-and-bind form; bare local console identifiers use the full profile form when a result binding is needed, avoiding ambiguity with profile syntax. `write` uses the rest of its header as the path and discards the result; `patch` takes one complete V4A patch body. Built-in file profiles resolve relative paths through the Host workspace. HostLink `write`/`patch` currently resolve a relative path in the remote shell's own launch cwd because remote workspace routing is not yet exposed; prefer absolute paths when that distinction matters.

`windows-pwsh-admin` is console-only. JavaScript may create/bind it with `host.open`; direct `host.run`, admin handle `.run`, and admin `host.ns.console.run` command execution are rejected with a bang-syntax hint. Execute privileged commands as literal raw cells:

~~~text
host.ns.admin = await host.open({ on: "windows-pwsh-admin" });
! host.ns.admin adminResult
$path = 'C:\Program Files'
Get-ChildItem -LiteralPath $path | Select-Object -First 3
! <EOF>
return { status: adminResult.status, stdout: adminResult.stdout, stderr: adminResult.stderr };
~~~

Reuse this console with `! host.ns.admin result` (bound record), `! host.ns.admin` (unbound summary), or the full profile form. If the apply deadline arrives before approval, Host reports `waiting for UAC` and keeps the pending startup alive. Approve the existing prompt, then repeat the `host.open(...)` binding above on the same flow; Host reuses that session. Do not issue a second UAC request.

Headers and the exact terminator line `! <EOF>` must start in column 1. Payload text is preserved literally rather than JS-escaped, so a literal `! <EOF>` line cannot occur inside it. Bang scanning precedes JavaScript lexing, so a first-column bang marker inside a comment or template is still protocol syntax. Operations are exactly `run`, `console`, `write`, and `patch`; there is no `shell` alias.

If an intended complete long cell reports `missing ! <EOF>`, retry the complete cell once: incomplete tool-call generation can lose the terminator. Split only after repeated incomplete delivery or when edits are independently useful; avoid serial wait-and-retry writes by default.

## Files and workspace

For repository source edits, prefer a first-column raw bang `patch` as the default write path. For creating or replacing a whole text/source file, use a first-column raw bang `write` with the literal file body; raw cells exist specifically to avoid shell/JavaScript quoting workarounds. Do not base64-encode source/text merely to transport it through a shell, and do not default to Python/Perl/sed rewrite scripts or shell redirection merely to avoid quoting. Base64 is appropriate only when the data is intrinsically encoded that way or exact binary bytes are the subject; `host.readBytes`/`host.writeBytes` are the byte APIs. Use `host.patch` / `host.replace` when they are clearly simpler or the edit is already naturally structured.

Relative paths require `host.workspace.set({ on, cwd })`. Built-in execution profiles inherit that file workspace cwd unless they pass their own. Absolute paths may use a leading profile when routing is ambiguous, e.g. `host.read({ on: "wsl-ubuntu" }, "/home/me/app/a.ts")`.

File/capability constructors are asynchronous when they return runtime objects or contents; keep the canonical shape: `const src = await host.read("src/a.ts"); host.ns.dev = await host.open({ on: "windows-bash" }); const cap = await host.elevated.load("name");`. With the `windows-bash` profile, both `C:/work/app` and native Git Bash `/c/work/app` spellings are accepted for Host file/workspace paths.

Flow-local execution adapters provide only the capabilities they declare (currently `run` and/or `console`); they do not automatically share the Host filesystem or translate another execution world's paths. Pass a custom adapter's cwd explicitly through its execution context.

`replace` is exact and requires one match unless `{ replaceAll: true }`; failures distinguish `HOST_REPLACE_NO_MATCH` from `HOST_REPLACE_AMBIGUOUS_MATCH`. `write` replaces the whole file. `patch` is Codex V4A: it preflights every hunk and changes nothing if any hunk fails. Hunk diagnostics distinguish conditions such as `PATCH_NO_HUNK_MATCH` and `PATCH_AMBIGUOUS_HUNK_MATCH` and report the hunk/location without echoing an unbounded patch body: an ambiguous hunk lists each candidate with the line above it, and a missing hunk names the closest partial match and where it diverges. When the same lines occur more than once, start the hunk with `@@ <line>` naming a unique line above the target instead of guessing more context. Reads return `{ path, text, bytes }`; writes/patches return compact metadata. `host.read()` may load a whole text file up to the Host file-size cap for internal computation; use `startLine`/`endLine`, UTF-8 `offset`/`length`, or `.seek(...)` when projection is cheaper, and avoid returning a large raw body to the agent when a bounded result is sufficient.

### Finding source and files

Inside a known repository/tree, use `rg`/`find`/targeted reads for exact local text, file, or symbol-occurrence lookup. For structural navigation, cross-file ownership/dependency questions, impact, or multi-hop reasoning in a repository already admitted to GitNexus, prefer its repo-bound `query`/`context`/`impact`/`trace` surface and then use source reads for authoritative implementation detail; do not follow a successful structural `query()` with `rg` merely as a precaution. Use exact search afterward when the task requires exhaustive literal-occurrence or absence checking, or when returned evidence gives a concrete missing-token hypothesis. If sustained structural work is expected but GitNexus is not yet admitted, consult its `skill()` first. For broad or full-machine discovery outside a known tree, use indexed tools instead of recursive scans: on Windows `es.exe` for filenames and `ATGUI.ps1` for file contents; in WSL `locate` for filenames.

## Observe

`host.observe.image(input)` accepts PNG/JPEG/WebP bytes, path, data URL, or screenshot result; `host.observe.audio(input)` similarly accepts WAV/MP3/FLAC/Ogg. Each returns a small JSON stub while the actual media is emitted as a sibling MCP content block. Do not return raw media buffers or base64.

When Host starts with `HOST_MEDIA_MODE=handle` or `--media-handles`, observations instead return an opaque `id` in their JSON stub and `host_apply` omits the sibling media block. In that mode the top-level MCP catalog also exposes `media({ ids })`; call that direct Host tool with one or more returned ids to receive the original image/audio content blocks in the same order. The `media` tool is absent in normal inline mode.

## Optional capabilities

Some optional capabilities have local prerequisites that are deliberately not required for the base Host runtime. When such a capability reports missing prerequisites, consult the matching document under `host/bootstrap/`; those files describe what the machine needs without making optional tooling a Host startup dependency.

- `host.cdp.list/attach/newPage` provides native Chrome DevTools handles. Closing a handle does not close its tab; use `Page.close` or `Target.closeTarget` to destroy the target.
- `host.browser.launch({ engine: "camoufox"|"chrome", headless? })` returns native Playwright objects and defaults headless unless a visible window is requested. `chrome` uses the installed Google Chrome through Playwright's `channel: "chrome"`; `camoufox` uses the separately fetched Camoufox browser payload. Retain the root browser when persistence matters.
- `host.desktop` is the browser-like Windows computer-use surface. `process(...).window(...)` returns a lazy window object; `click/type/key/scroll/screenshot/dispatch` may use Umbriel semantic, posted-message, visual, and physical fallbacks.
- `host.gui` is the mechanism-level Windows GUI surface. Window objects are lazy identity descriptions re-resolved on every operation, not cached HWNDs. Final 0 matches fail absent; multiple matches fail `ambiguous_target`. Use `uia.inspect`/`ui(selector)`, `post.*`, `physical.*`, `capture({via:"printWindow"|"wgc"})`, or `raw.postMessage` when that exact mechanism matters. It never silently changes mechanism or reports message delivery as verified semantic success.
- `host.frida.list()` lists local processes and `host.frida.attach(pidOrExactName)` returns a native Frida session. When another owner already has a Frida agent in the target and publishes a control endpoint, pass it explicitly: `host.frida.attach(pid, {address: '127.0.0.1:PORT'})` (and `host.frida.list({address})`) use that owner's device, so scripts run in its existing agent. A plain `attach(pid)` on such a process injects a second agent whose hooks and patches can collide with the owner's. Host never detects an agent and never falls back to local injection when an address is given. `session.eval(source)` is a one-shot probe; `session.script(source)` retains message/RPC state; `session.module(name)` prebinds `Process.getModuleByName(name)` for the same eval/script surface. Injected code is ordinary Frida JavaScript. An eval result is JSON, except bytes: an `ArrayBuffer` or typed array anywhere in it arrives as `{bytes, hex}` (64 KiB per value; read larger ranges in pieces), and `NativePointer`/`Int64`/`UInt64` arrive as strings. Use Frida's own byte tools instead of per-byte loops: `ptr.readByteArray(n)`, `hexdump(ptr, {length})`, `ptr.writeByteArray([0x0f, 0x8b])`. Patch code with `Memory.patchCode(addr, size, code => code.writeByteArray(bytes))`, writing through the callback's `code` pointer, then read the bytes back and compare; Frida does not verify a write. `MemoryAccessMonitor.enable` takes `{base, size}` (there is no `Range` constructor). Pointer arithmetic takes pointers, numbers, hex strings or `uint64()`, never a BigInt.
- `host.ns.mcp["server-name"].list()` shows a configured nested MCP catalog. If it exposes `README_FIRST`, call that before other tools, then use `.call(name, args)`.
- `host.elevated` loads project-local capabilities. Prefer an existing catalog capability over rebuilding stable mechanics. `list()` gives summaries, `doc(name)` the contract, and `load(name)` the capability. Calling `load(name, opts)` again is the reload/refresh operation: use the newly returned object. `remove(name)` is deprecated, deliberately does nothing, and fails with guidance instead of deleting capability files. There is no programmatic unregister operation; to permanently remove a registered capability, delete its directory under `host-elevated/` directly. Inspect `source(name)` or use `register(...)` only when the user explicitly asks to revise/create a capability. For a new capability, first inspect one peer's `list()`/`doc(name)` and copy its contract shape, not implementation. Register with `await host.elevated.register({ name, summary, usageLine, doc, source })`; source is a Host-process ESM factory and bare imports resolve from the Host Node installation's `npm root -g`.
- A retained elevated capability can use `background.host.current()` inside a later apply to obtain that same flow's active Host API. Use it for apply-scoped operations such as `frida.list/attach`; a factory's original `host` remains gated to its loading apply.
- Elevated capabilities use `routines.*` for executable lowering of stabilized skill fragments. A routine must originate from an admitted reusable skill pattern and may hide ordering, binding, lifecycle, rollback, and invariant enforcement only after those degrees of freedom no longer carry task semantics. `skill()` decides when/why; `routines.*` performs the compiled choreography; direct methods remain mechanism-level primitives.

### Available

{{elevated_catalog}}
