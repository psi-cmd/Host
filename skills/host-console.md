# Host console

`README_FIRST()` bootstraps one Host flow and returns its flow id plus this manual. Call it once before the first normal Host use of that flow, then reuse that exact id directly with later `host_apply` calls. A tool-result continuation or another `host_apply` is not a reason to call `README_FIRST` again. Call it again only when a handoff/subtask contract or Host explicitly requires re-orientation; if the effective manual is unchanged, an explicit repeat returns only the pinned invariants, while a changed manual/catalog returns the full manual.

`host_apply({ edit, id?, timeout? })` evaluates fresh JavaScript with `host` and `console` in scope. Omitting `id` is a low-level/test allocation path that creates a separate flow and no README receipt. Do not call `GET_FUNCTION_SCHEMA` for this mount.

## Pinned invariants

- Reuse the exact flow id returned by `README_FIRST` (or a deliberately id-less `host_apply`); `host.ns` and the workspace are flow-local.
- `host.id` is that same read-only flow id inside every apply. Treat it as the namespace identity for flow-owned persistent state.
- Each apply is fresh JavaScript. Persist deliberate state through top-level `host.ns.*`, files, or external process state; unretained live handles close at apply cleanup.
- `host.run` is one-shot. Every process launch names an explicit profile: built-ins are `windows-bash`, `windows-pwsh`, `windows-pwsh-admin`, and `wsl-<distro>`; flows may register more with `host.profiles.register(...)`. `windows-pwsh-admin` is console-only, and only privileged command execution is raw-bang-only. JavaScript `host.open({ on: "windows-pwsh-admin" })` is allowed for creating/binding the persistent console object to `host.ns`; direct `host.run(...)`, admin handle `.run(...)`, and `host.ns.console.run(...)` command execution is rejected with a bang-syntax hint. Execute commands with a first-column bang console target such as `! host.ns.admin adminResult`; the optional trailing result target receives that command's `{status,stdout,stderr,error,...}` run record. If the apply deadline arrives before approval, Host reports `waiting for UAC` but keeps that pending console alive for the same flow; after the user approves the existing prompt, repeat the same `host.open(...)` binding on that flow and then reuse the bang target. Do not issue a second UAC request.
- Flow-local profiles survive later applies with the same id and disappear with `host.close()` / runtime teardown. HostLink-connected machines are process-wide profiles instead: the remote machine chooses its profile name, it appears automatically in every flow's `host.profiles.list()` while connected, and it disappears when that connection closes. Common Windows/WSL choices are documented inline below; call `host.profiles.doc()` only for advanced HostLink, interactive-runtime, custom-adapter, protocol, or SSH profile details.
- Inside a known repository/tree, use `rg`/`find`/targeted reads for exact local text, file, or symbol-occurrence lookup. For structural navigation, cross-file ownership/dependency questions, impact, or multi-hop reasoning in a repository already admitted to GitNexus, prefer its repo-bound `query`/`context`/`impact`/`trace` surface and then use source reads for authoritative implementation detail; do not follow a successful structural `query()` with `rg` merely as a precaution. Use exact search afterward when the task requires exhaustive literal-occurrence or absence checking, or when returned evidence gives a concrete missing-token hypothesis. If sustained structural work is expected but GitNexus is not yet admitted, consult its `skill()` first. For broad or full-machine discovery outside a known tree, use indexed tools instead of recursive scans: on Windows `es.exe` for filenames and `ATGUI.ps1` for file contents; in WSL `locate` for filenames.
- For repository source edits, prefer a first-column raw bang `patch` as the default write path. Use `host.patch` / `host.replace` when they are clearly simpler or the edit is already naturally structured. `host.read`/`host.write` are UTF-8 text APIs; use `host.readBytes`/`host.writeBytes` when exact file bytes matter. Do not default to Python/Perl/sed source-rewrite scripts or shell redirection merely to perform source edits.
- Raw bang cells are first-column `! <profile> run [target]`, `console <console-target> [result-target]`, `write <path>`, or `patch`, terminated by first-column `! <EOF>`. Console reuse may use `! <target>`; a persistent `host.ns.*` console may also use `! <target> <result-target>` to bind that command's run record. Prefer raw cells for multiline or quoting-heavy shell payloads over embedding shell inside a JavaScript string; result targets receive the usual `{status,stdout,stderr,error,...}` record.
- An unbound bang `run` or `console` command is still observable: its status/stdout/stderr/error summary is returned in top-level `unboundResults`. Each cell's stdout+stderr shares an 8,000-character text budget, all unbound cells in one apply share a 16,000-character text budget, and oversized streams are middle-clipped. Bind a result target only when later JavaScript needs the full run record.
- A `missing ! <EOF>` on an intended complete long raw cell can be an occasional incomplete model/tool-call generation rather than evidence that the payload is intrinsically too large. Retry the same complete raw cell once before splitting it. Split only after repeated incomplete delivery or when independent edits are semantically useful; do not serialize large writes into many wait-and-retry steps by default.
- A failed `host_apply` returns a bounded plaintext `traceback` showing which Host operations actually completed, failed, or remained in flight. Use that trace for failure attribution: the history row's `apis` field is only a static source index and does not identify the failing API. Long string arguments are represented as `<string N chars>` instead of replayed. Bang constructs use stable referents such as `bang[2]@L37`, including syntax failures before execution.
- `host.message(targetId, text)` queues one-shot peer mail and returns `{from,to,queued:true}`. A receiving apply gets `mail:[{from,text}]`; every successfully queued mail is also appended to persistent receive history. `host.inbox.history({offset?,limit?,from?})` reads this flow's history, with negative offsets counting from the end and optional sender filtering. If one mail is returned its stored text is returned in full; multi-mail reads preview each message at 8,000 chars and mark incomplete text with `truncated:true` (including old backfill that was already incomplete).
- All `host.task.*` operations are asynchronous and must be awaited. `await host.task.submit({tag,requirement})` publishes one persistent work unit and automatically binds the current `host.id` as producer provenance. `await host.task.peek({tag?,staleAfterMs?})` is a compact task index partitioned into `queued`, `active`, `timedOut`, and `completed`: it exposes exact tags plus bounded requirement/report previews, and claimed rows show their worker flow id and latest Host apply activity. `await host.task.pick(taskId)` atomically claims one task for the current `host.id` and returns the authoritative full task text after successful claim. `await host.task.complete(taskId, report)` closes it with the worker report. Producer and claimant exchange task-scoped context through `await host.task.message(taskId,text)`. `await host.task.get(taskId)` is a side-effect-free full read available to any Host flow and includes `producerFlowId`, so independent agents can audit the exact task, result, communication, and origin without claiming it. Do not serialize an un-awaited task Promise: `JSON.stringify(...)` will make that programming error look like `{}` rather than a task result.
- `host.inbox.onMailAfterApplyOnce(callback|null)` arms one one-shot post-apply mail hook for this flow; `onMailAfterApply(...)` remains a compatibility alias. It fires after the current apply has ended when queued mail is available, without consuming that mail. Later `host_apply` calls without mail leave it armed. If a later apply actually claims queued mail for this flow, that consumption cancels the hook and the consuming apply result carries a warning.
- `host.inbox.onMail(callback|null)` installs/cancels one process-local persistent mail listener for this flow. It survives later mail claims and receives `{pending,sequence,senders}` whenever new queued mail becomes observable while the flow has no active apply. `host.inbox.pendingCount({from?})` can count all queued mail or only mail from selected sender flow ids.
- Consult the full manual when detailed file, bang-cell, console, browser/CDP/Frida, media, MCP, or elevated-capability semantics matter.

## Flow, namespace, and messaging

Every `host_apply` result carries `{ id, value }` once a flow exists, including failures. The id names a namespace/trajectory, not a console. Another agent that knows it may call `host.message(targetId, text)` even if that flow has no current namespace in this Host process. Messages are delivered once; queued messages preserve order, and the ordinary Host result `mail:[{from,text}]` is the delivery/consumption boundary. Delivery state is process-local, while receive history is persistent and readable with `host.inbox.history({ offset?, limit?, from? })`; `offset` defaults to `-10`, `limit` defaults to `10`, and `from` accepts one sender flow id or an array. One-result reads return stored text in full; multi-result reads preview each mail at 8,000 characters.

Tasks are a separate coordination plane from peer mail. The submitted payload deliberately contains only `tag` and `requirement`; Host automatically records the submitting flow id as producer provenance and owns the generated task id, timestamps, claimant flow id, report, and task-thread messages. `peek()` is discovery rather than task retrieval: exact `tag` filtering is available, full requirement/thread text and producer identity are omitted, and previews report their original char count plus truncation state. `get(id)` is the side-effect-free audit/detail surface and exposes `producerFlowId` together with the full persistent task thread and result. Picking starts the task's activity clock but does not create a parent/child relation. A timed-out row is observational only: Host never automatically releases or reassigns a claim. The default stale threshold is 30 minutes (`HOST_TASK_STALE_MS`), and an active Host apply suppresses timeout classification; otherwise the board compares the current time with the later of `pickedAt` and the claimant flow's `lastApplyAt`.

The sandbox is `{ host, console }`; there is no direct `fs` or `fetch`. `setTimeout`/`clearTimeout` are apply-scoped: awaited timers work normally, while pending timers are cancelled when the apply ends. Put retained live handles directly on a top-level user key such as `host.ns.dev`; nesting a handle inside another object does not retain it. Reserved keys must not be overwritten:

- `host.ns.console` — this flow's default persistent console.
- `host.ns.workspace` — alias of `host.workspace`.
- `host.ns.mcp` — configured process-wide MCP clients.

A console exposes readonly profile metadata, accumulated `output`, `lastResult`, and `read() -> { text, truncated }`, which drains unread output. `lastResult` preserves the most recent terminal run record even when its originating apply already timed out. Runs on one console are queued. `close()` drops that console; `await host.close()` drops this flow's user namespace, workspace, retained handles, and local profiles.

## Local flow attach

From the Host repository, an operator may run `npm run host:attach -- <flow-id>` (equivalently `node host/attach.mjs <flow-id>`) to attach a local Node REPL to the live Host MCP process that actually owns the flow. Each Host process advertises an ephemeral loopback endpoint under `.cache/host-attach/`; the CLI probes the live runtimes and selects the one in which that flow is resident.

The attached REPL executes inside that Host process, not in a client-side proxy realm. It exposes `host`, `flowId`, and `hostApply(source, { timeoutMs? })`; `host.ns` is the same flow-local backing namespace used by `host_apply`. Node REPL lexical bindings persist across commands, top-level `await` works, and tab completion inspects the live objects. Direct REPL evaluation has no Host apply deadline, although individual Host operations still honor their own explicit/default timeouts. Handles created directly in the REPL but not retained on `host.ns` live until detach and are then cleaned up; top-level `host.ns.*` handles remain flow-owned after detach.

Use `hostApply(...)` when the exact apply protocol matters, especially first-column raw bang cells, apply-scoped timers, or apply result wrapping. `hostApply` calls the ordinary Host apply path on the same flow and therefore keeps the ordinary apply timeout ceiling. `host.observe.*` can be invoked from the direct REPL, but the terminal only reports observation metadata rather than emitting MCP media content.

## Profiles and execution

A profile is the execution adapter selected by `on`. For ordinary work, choose among these built-ins without consulting another manual:

- `windows-bash` — native Git Bash; prefer for ordinary Windows repository/CLI work when Bash syntax is convenient.
- `windows-pwsh` — native PowerShell 7; prefer for Windows-native administration and PowerShell syntax.
- `windows-pwsh-admin` — elevated PowerShell 7; console-only and privileged command execution is raw-bang-only. Follow the UAC reuse invariant above.
- `wsl-<distro>`, e.g. `wsl-ubuntu` — Bash inside that Linux guest; use it when command/filesystem semantics should belong to WSL rather than Windows.

There is no default profile and no `shell` alias. Built-ins lock syntax, quoting, cwd conversion, and launcher; select them with `on` rather than transport overrides. `host.profiles.list()` discovers built-ins, connected HostLink execution worlds, and flow-local registrations; `host.profiles.get(name)` inspects one entry. Profiles can also represent live browser, Python application, or Wolfram execution worlds. HostLink transport permits independent logical operations to remain in flight concurrently; any serialization belongs to the target execution world or a particular logical console, not to the link itself. Before creating adapters, using HostLink bootstraps, using SSH/profile protocol helpers, or relying on advanced lifecycle/capability semantics, call `host.profiles.doc()` for the expanded profile manual.

`host.run({ on, cwd?, timeoutMs?, maxOutputChars? }, line)` starts a fresh process each time; its `cd` does not affect later calls. Chain dependent commands in one payload, use a workspace, or keep a console. Independent runs may use `Promise.all`. Run records contain `status` plus a serialized JavaScript `error`: normal process exits, including nonzero statuses, have `error: null`; timeouts have `error.name === "TimeoutError"` and `error.code === "HOST_COMMAND_TIMEOUT"`; spawn, stream, and capture failures retain their JavaScript error name and available system fields. One-shot output may be a tail; inspect `stdoutTruncated`, `stderrTruncated`, or `outputTruncated` and raise `maxOutputChars` when needed.

`timeout` on `host_apply` is only the apply execution deadline and does not cancel an in-flight console command. Pending `windows-pwsh-admin` startup is likewise not cancelled: if UAC is still awaiting consent when the deadline arrives, Host reports `waiting for UAC` and keeps the same flow-scoped startup alive so approval can happen afterward; after approval, the next apply must use the same raw bang console target to reclaim that session and must not issue a second UAC request. If a child itself must stop by a deadline, use an OS-level timeout or leave work on a retained console and poll later. A lone `exit` closes a persistent console; use a child such as `bash -c "exit 7"` when only its status matters.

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

A plain target is apply-local; `host.ns.<identifier>` can persist. `run` assigns its full result when a target is present; without one, a bounded summary is surfaced automatically in top-level `unboundResults`. `console` keeps the console object at its console target and, when a separate result target is supplied, assigns that command's full run record there; without a result target, the bounded summary is likewise surfaced in `unboundResults`. The console target and result target must differ. For example:

~~~text
! windows-pwsh run r
$x = Get-ChildItem 'C:\Program Files'
$x | Select-Object -First 3
! <EOF>
console.log(r.stdout);
~~~

A full `console` header creates a missing target with `host.open({ on })`, then runs the payload; an existing target must be a Host console on the same profile. `! <target>` reuses an existing console. For persistent `host.ns.*` consoles, `! <target> <result-target>` is the compact reuse-and-bind form; bare local console identifiers use the full profile form when a result binding is needed, avoiding ambiguity with profile syntax. `write` uses the rest of its header as the path and discards the result; `patch` takes one complete V4A patch body. Built-in file profiles resolve relative paths through the Host workspace. HostLink `write`/`patch` currently resolve a relative path in the remote shell's own launch cwd because remote workspace routing is not yet exposed; prefer absolute paths when that distinction matters.

`windows-pwsh-admin` is stricter only at the command boundary: JavaScript may create and bind the console object, while privileged commands must use raw bang console cells so JavaScript string/template escaping cannot alter the PowerShell payload before execution. Canonical form:

~~~text
host.ns.admin = await host.open({ on: "windows-pwsh-admin" });
! host.ns.admin adminResult
$path = 'C:\\Program Files'
Get-ChildItem -LiteralPath $path | Select-Object -First 3
! <EOF>
return { status: adminResult.status, stdout: adminResult.stdout, stderr: adminResult.stderr };
~~~

After that console exists, reuse it with `! host.ns.admin result` whenever the caller needs that command's run record, or `! host.ns.admin` for side effects only. The full `! windows-pwsh-admin console host.ns.admin result` form also remains valid. If the first apply returned `waiting for UAC` before the JS assignment completed, approve the already-open UAC prompt and repeat `host.ns.admin = await host.open({ on: "windows-pwsh-admin" })` on the same flow; Host reuses the pending flow-scoped admin session rather than launching another UAC request.

Headers and the exact terminator line `! <EOF>` must start in column 1. Payload text is preserved literally rather than JS-escaped, so a literal `! <EOF>` line cannot occur inside it. Bang scanning precedes JavaScript lexing, so a first-column bang marker inside a comment or template is still protocol syntax. Operations are exactly `run`, `console`, `write`, and `patch`; there is no `shell` alias.

## Files and workspace

For repository source edits, prefer a first-column raw bang `patch` first; use `host.patch` / `host.replace` when they are clearer for the specific edit. Prefer `host.read`, `host.write`, and these patch/replace primitives over shell redirection, base64, or ad-hoc Python/Perl/sed rewrite scripts. Relative paths require `host.workspace.set({ on, cwd })`. Built-in execution profiles inherit that file workspace cwd unless they pass their own. Absolute paths may use a leading profile when routing is ambiguous, e.g. `host.read({ on: "wsl-ubuntu" }, "/home/me/app/a.ts")`.

File/capability constructors are asynchronous when they return runtime objects or contents; keep the canonical shape: `const src = await host.read("src/a.ts"); host.ns.dev = await host.open({ on: "windows-bash" }); const cap = await host.elevated.load("name");`. With the `windows-bash` profile, both `C:/work/app` and native Git Bash `/c/work/app` spellings are accepted for Host file/workspace paths.

Flow-local execution adapters provide only the capabilities they declare (currently `run` and/or `console`); they do not automatically share the Host filesystem or translate another execution world's paths. Pass a custom adapter's cwd explicitly through its execution context.

`replace` is exact and requires one match unless `{ replaceAll: true }`; failures distinguish `HOST_REPLACE_NO_MATCH` from `HOST_REPLACE_AMBIGUOUS_MATCH`. A failed apply returns the stable identifier as `code` (with `details` when present) beside a plain `error` message; branch on `code`, never on message text. `write` replaces the whole file. `patch` is Codex V4A: it preflights every hunk and changes nothing if any hunk fails. Hunk diagnostics distinguish conditions such as `PATCH_NO_HUNK_MATCH` and `PATCH_AMBIGUOUS_HUNK_MATCH` and report the hunk/location without echoing an unbounded patch body: an ambiguous hunk lists each candidate with the line above it, and a missing hunk names the closest partial match and where it diverges. When the same lines occur more than once, start the hunk with `@@ <line>` naming a unique line above the target instead of guessing more context. Reads return `{ path, text, bytes }`; writes/patches return compact metadata. `host.read()` may load a whole text file up to the Host file-size cap for internal computation; use `startLine`/`endLine`, UTF-8 `offset`/`length`, or `.seek(...)` when projection is cheaper, and avoid returning a large raw body to the agent when a bounded result is sufficient.

## Observe

`host.observe.image(input)` accepts PNG/JPEG/WebP bytes, path, data URL, or screenshot result; `host.observe.audio(input)` similarly accepts WAV/MP3/FLAC/Ogg. Each returns a small JSON stub while the actual media is emitted as a sibling MCP content block. Do not return raw media buffers or base64.

When Host starts with `HOST_MEDIA_MODE=handle` or `--media-handles`, observations instead return an opaque `id` in their JSON stub and `host_apply` omits the sibling media block. In that mode the top-level MCP catalog also exposes `media({ ids })`; call that direct Host tool with one or more returned ids to receive the original image/audio content blocks in the same order. The `media` tool is absent in normal inline mode.

## Optional capabilities

- `host.cdp.list/attach/newPage` provides native Chrome DevTools handles. Closing a handle does not close its tab; use `Page.close` or `Target.closeTarget` to destroy the target.
- `host.browser.launch({ engine: "camoufox", headless? })` returns native Playwright objects and defaults headless unless a visible window is requested. Retain the root browser when persistence matters.
- `host.desktop` is the browser-like Windows computer-use surface. `process(...).window(...)` returns a lazy window object; `click/type/key/scroll/screenshot/dispatch` may use Umbriel semantic, posted-message, visual, and physical fallbacks.
- `host.gui` is the mechanism-level Windows GUI surface. Window objects are lazy identity descriptions re-resolved on every operation, not cached HWNDs. Final 0 matches fail absent; multiple matches fail `ambiguous_target`. Use `uia.inspect`/`ui(selector)`, `post.*`, `physical.*`, `capture({via:"printWindow"|"wgc"})`, or `raw.postMessage` when that exact mechanism matters. It never silently changes mechanism or reports message delivery as verified semantic success.
- `host.frida.list()` lists local processes and `host.frida.attach(pidOrExactName)` returns a native Frida session. `session.eval(source)` is a one-shot probe; `session.script(source)` retains message/RPC state; `session.module(name)` prebinds `Process.getModuleByName(name)` for the same eval/script surface. Injected code is ordinary Frida JavaScript.
- `host.ns.mcp["server-name"].list()` shows a configured nested MCP catalog. If it exposes `README_FIRST`, call that before other tools, then use `.call(name, args)`.
- `host.elevated` loads project-local capabilities. Prefer an existing catalog capability over rebuilding stable mechanics. `list()` gives summaries, `doc(name)` the contract, and `load(name)` the capability. Calling `load(name, opts)` again is the reload/refresh operation: use the newly returned object. `remove(name)` is deprecated, deliberately does nothing, and fails with guidance instead of deleting capability files. There is no programmatic unregister operation; to permanently remove a registered capability, delete its directory under `host-elevated/` directly. Inspect `source(name)` or use `register(...)` only when the user explicitly asks to revise/create a capability. For a new capability, first inspect one peer's `list()`/`doc(name)` and copy its contract shape, not implementation. Register with `await host.elevated.register({ name, summary, usageLine, doc, source })`; source is a Host-process ESM factory and bare imports resolve from the Host Node installation's `npm root -g`.
- A retained elevated capability can use `background.host.current()` inside a later apply to obtain that same flow's active Host API. Use it for apply-scoped operations such as `frida.list/attach`; a factory's original `host` remains gated to its loading apply.
- Elevated capabilities use `routines.*` for executable lowering of stabilized skill fragments. A routine must originate from an admitted reusable skill pattern and may hide ordering, binding, lifecycle, rollback, and invariant enforcement only after those degrees of freedom no longer carry task semantics. `skill()` decides when/why; `routines.*` performs the compiled choreography; direct methods remain mechanism-level primitives.

### Available

{{elevated_catalog}}
