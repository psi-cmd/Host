# Host console

`README_FIRST()` bootstraps one Host flow and returns its flow id plus this manual. Call it once before the first normal Host use of that flow, then reuse that exact id directly with later `host_apply` calls. A tool-result continuation or another `host_apply` is not a reason to call `README_FIRST` again. Call it again only when a handoff/subtask contract or Host explicitly requires re-orientation; if the effective manual is unchanged, an explicit repeat returns only the pinned invariants, while a changed manual/catalog returns the full manual.

`host_apply({ edit, id?, timeout? })` evaluates fresh JavaScript with `host` and `console` in scope. Omitting `id` is a low-level/test allocation path that creates a separate flow and no README receipt. Do not call `GET_FUNCTION_SCHEMA` for this mount.

## Pinned invariants

- Reuse the exact flow id returned by `README_FIRST` (or a deliberately id-less `host_apply`); `host.ns` and the workspace are flow-local.
- `host.id` is that same read-only flow id inside every apply. Treat it as the namespace identity for flow-owned persistent state.
- Each apply is fresh JavaScript. Persist deliberate state through top-level `host.ns.*`, files, or external process state; unretained live handles close at apply cleanup.
- `host.run` is one-shot. Every process launch names an explicit profile: built-ins are `windows-bash`, `windows-pwsh`, `windows-pwsh-admin`, and `wsl-<distro>`; flows may register more with `host.profiles.register(...)`. `windows-pwsh-admin` is console-only, and only privileged command execution is raw-bang-only. JavaScript `host.open({ on: "windows-pwsh-admin" })` is allowed for creating/binding the persistent console object to `host.ns`; direct `host.run(...)`, admin handle `.run(...)`, and `host.ns.console.run(...)` command execution is rejected with a bang-syntax hint. Execute commands with a first-column bang console target such as `! host.ns.admin adminResult`; the optional trailing result target receives that command's `{status,stdout,stderr,error,...}` run record. If the apply deadline arrives before approval, Host reports `waiting for UAC` but keeps that pending console alive for the same flow; after the user approves the existing prompt, repeat the same `host.open(...)` binding on that flow and then reuse the bang target. Do not issue a second UAC request.
- Flow-local profiles survive later applies with the same id and disappear with `host.close()` / runtime teardown. HostLink-connected machines are process-wide profiles instead: the remote machine chooses its profile name, it appears automatically in every flow's `host.profiles.list()` while connected, and it disappears when that connection closes.
- Inside a known repository/tree, use `rg`/`find`/targeted reads for exact local text, file, or symbol-occurrence lookup. For structural navigation, cross-file ownership/dependency questions, impact, or multi-hop reasoning in a repository already admitted to GitNexus, prefer its repo-bound `query`/`context`/`impact`/`trace` surface and then use source reads for authoritative implementation detail; do not follow a successful structural `query()` with `rg` merely as a precaution. Use exact search afterward when the task requires exhaustive literal-occurrence or absence checking, or when returned evidence gives a concrete missing-token hypothesis. If sustained structural work is expected but GitNexus is not yet admitted, consult its `skill()` first. For broad or full-machine discovery outside a known tree, use indexed tools instead of recursive scans: on Windows `es.exe` for filenames and `ATGUI.ps1` for file contents; in WSL `locate` for filenames.
- Raw bang cells are first-column `! <profile> run [target]`, `console <console-target> [result-target]`, `write <path>`, or `patch`, terminated by first-column `! <EOF>`. Console reuse may use `! <target>`; a persistent `host.ns.*` console may also use `! <target> <result-target>` to bind that command's run record. Prefer raw cells for multiline or quoting-heavy shell payloads over embedding shell inside a JavaScript string; result targets receive the usual `{status,stdout,stderr,error,...}` record.
- A failed `host_apply` returns a bounded plaintext `traceback` showing which Host operations actually completed, failed, or remained in flight. Use that trace for failure attribution: the history row's `apis` field is only a static source index and does not identify the failing API. Long string arguments are represented as `<string N chars>` instead of replayed. Bang constructs use stable referents such as `bang[2]@L37`, including syntax failures before execution.
- `host.message(targetId, text)` queues one-shot peer mail and returns `{from,to,queued:true}`. A receiving apply gets `mail:[{from,text}]`; every successfully queued mail is also appended to persistent receive history. `host.inbox.history({offset?,limit?,from?})` reads this flow's history, with negative offsets counting from the end and optional sender filtering. If one mail is returned its stored text is returned in full; multi-mail reads preview each message at 8,000 chars and mark incomplete text with `truncated:true` (including old backfill that was already incomplete).
- `host.inbox.onMailAfterApplyOnce(callback|null)` arms one one-shot post-apply mail hook for this flow; `onMailAfterApply(...)` remains a compatibility alias. It fires after the current apply has ended when queued mail is available, without consuming that mail. Later `host_apply` calls without mail leave it armed. If a later apply actually claims queued mail for this flow, that consumption cancels the hook and the consuming apply result carries a warning.
- `host.inbox.onMail(callback|null)` installs/cancels one process-local persistent mail listener for this flow. It survives later mail claims and receives `{pending,sequence,senders}` whenever new queued mail becomes observable while the flow has no active apply. `host.inbox.pendingCount({from?})` can count all queued mail or only mail from selected sender flow ids.
- Consult the full manual when detailed file, bang-cell, console, browser/CDP/Frida, media, MCP, or elevated-capability semantics matter.

## Flow, namespace, and messaging

Every `host_apply` result carries `{ id, value }` once a flow exists, including failures. The id names a namespace/trajectory, not a console. Another agent that knows it may call `host.message(targetId, text)` even if that flow has no current namespace in this Host process. Messages are delivered once; queued messages preserve order, and the ordinary Host result `mail:[{from,text}]` is the delivery/consumption boundary. Delivery state is process-local, while receive history is persistent and readable with `host.inbox.history({ offset?, limit?, from? })`; `offset` defaults to `-10`, `limit` defaults to `10`, and `from` accepts one sender flow id or an array. One-result reads return stored text in full; multi-result reads preview each mail at 8,000 characters.

The sandbox is `{ host, console }`; there is no direct `fs` or `fetch`. `setTimeout`/`clearTimeout` are apply-scoped: awaited timers work normally, while pending timers are cancelled when the apply ends. Put retained live handles directly on a top-level user key such as `host.ns.dev`; nesting a handle inside another object does not retain it. Reserved keys must not be overwritten:

- `host.ns.console` — this flow's default persistent console.
- `host.ns.workspace` — alias of `host.workspace`.
- `host.ns.mcp` — configured process-wide MCP clients.

A console exposes readonly profile metadata, accumulated `output`, `lastResult`, and `read() -> { text, truncated }`, which drains unread output. `lastResult` preserves the most recent terminal run record even when its originating apply already timed out. Runs on one console are queued. `close()` drops that console; `await host.close()` drops this flow's user namespace, workspace, retained handles, and local profiles.

## Profiles and execution

A profile is an execution adapter: it owns how a command reaches and is interpreted by an endpoint. SSH, proxies, containers, serial bridges, and REPLs are adapter implementations, not separate Host routing kinds.

Locked built-ins:

- `windows-bash` — native Git Bash; prefer for ordinary Windows work.
- `windows-pwsh` — native PowerShell 7.
- `windows-pwsh-admin` — native elevated PowerShell 7. It is console-only; JavaScript may create/bind the console object with `host.ns.admin = await host.open({ on: "windows-pwsh-admin" })`, but privileged PowerShell payloads must execute through raw bang console cells. Direct JS command APIs are rejected. After binding, use `! host.ns.admin result` when the caller needs the run record, then inspect `result.status`, `result.stdout`, `result.stderr`, or `result.error`. A Host apply may time out while the consent dialog is still pending; in that case the result says `waiting for UAC`, the pending console survives apply cleanup, and after approval a repeated `host.open(...)` on the same flow reclaims that same session. Never issue a second UAC request for that pending session.
- `wsl-<distro>`, e.g. `wsl-ubuntu` — that WSL guest.

Built-ins fix shell syntax, quoting, cwd conversion, and launcher. Do not pass `kind`, `distro`, `shell`, `via`, or other transport overrides. `host.profiles.list()` lists built-ins, currently connected HostLink profiles, and this flow's local profiles; `host.environments` is the compatibility listing. Connected entries carry `connected: true` and are runtime-wide rather than owned by the current flow. Shell HostLink profiles expose `run`, `console`, `write`, and `patch`; `write`/`patch` are lowered through the connected shell and do not require Node, Python, or a separate file-transfer protocol on the remote machine. Interactive HostLink profiles expose `run`/`console` directly against an already-running execution realm and carry `kind: "interactive"` plus a `language` field. `read`, `replace`, and remote `workspace` routing are not yet provided.

Interactive bootstrap endpoints are `/host-link/exec.js?profile=<name>` for JavaScript, `/host-link/exec.py?profile=<name>` for Python, and `/host-link/exec.wl?profile=<name>` for Wolfram Language. The Python form is a single pasteable stdlib-only `exec(...)` expression that captures the current globals/locals. It exposes `__hostlink__` for connection diagnostics; default execution is on its daemon worker thread, while a predeclared callable `__hostlink_dispatch__(callback)` can schedule each command onto an embedded host's required main/UI thread. The Wolfram form uses `URLSubmit` over HostLink's generic HTTPS long-poll execution endpoint, evaluates in the captured `$Context`/`$ContextPath`, and returns exact/held symbolic results as tagged InputForm expressions when they are not directly JSON-compatible.

Register a temporary adapter with `host.profiles.register(name, adapter)`. Process-backed adapters may provide `oneShot(command, context)` returning `[exe, ...args]` or `{ exe, args?, env?, cwd?, stdin? }`, and/or a console adapter with `spawn()`, `frame(command, marker)`, optional `init(cwd)`, and optional `end(marker)`. A direct execution adapter may instead provide async `execute(source, context) -> { status?, stdout?, stderr?, value?, error? }`; Host then exposes both `run` and `console` without spawning a process, so an adapter can represent an embedded interpreter or application execution world. `host.profiles.protocols` provides reusable `bash`, `pwsh`, `node`, and `python` framing for process-backed REPLs. SSH helpers are `host.profiles.helpers.ssh.bash(...)` / `.pwsh(...)`; targets may be SSH-config aliases or parameter objects with optional `port`, `identityFile`, `proxyJump`, `configFile`, `sshArgs`, and executable overrides.

`host.run({ on, cwd?, timeoutMs?, maxOutputChars? }, line)` starts a fresh process each time; its `cd` does not affect later calls. Chain dependent commands in one payload, use a workspace, or keep a console. Independent runs may use `Promise.all`. Run records contain `status` plus a serialized JavaScript `error`: normal process exits, including nonzero statuses, have `error: null`; timeouts have `error.name === "TimeoutError"` and `error.code === "ERR_HOST_COMMAND_TIMEOUT"`; spawn, stream, and capture failures retain their JavaScript error name and available system fields. One-shot output may be a tail; inspect `stdoutTruncated`, `stderrTruncated`, or `outputTruncated` and raise `maxOutputChars` when needed.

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

A plain target is apply-local; `host.ns.<identifier>` can persist. `run` assigns its result when a target is present and otherwise discards it. `console` keeps the console object at its console target and, when a separate result target is supplied, assigns that command's run record there. The console target and result target must differ. For example:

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

Prefer `host.read`, `host.replace`, `host.write`, and `host.patch` over shell redirection or base64. Relative paths require `host.workspace.set({ on, cwd })`. Built-in execution profiles inherit that file workspace cwd unless they pass their own. Absolute paths may use a leading profile when routing is ambiguous, e.g. `host.read({ on: "wsl-ubuntu" }, "/home/me/app/a.ts")`.

File/capability constructors are asynchronous when they return runtime objects or contents; keep the canonical shape: `const src = await host.read("src/a.ts"); host.ns.dev = await host.open({ on: "windows-bash" }); const cap = await host.elevated.load("name");`. With the `windows-bash` profile, both `C:/work/app` and native Git Bash `/c/work/app` spellings are accepted for Host file/workspace paths.

Flow-local execution adapters provide only the capabilities they declare (currently `run` and/or `console`); they do not automatically share the Host filesystem or translate another execution world's paths. Pass a custom adapter's cwd explicitly through its execution context.

`replace` is exact and requires one match unless `{ replaceAll: true }`; failures distinguish `HOST_REPLACE_NO_MATCH` from `HOST_REPLACE_AMBIGUOUS_MATCH`. `write` replaces the whole file. `patch` is Codex V4A: it preflights every hunk and changes nothing if any hunk fails. Hunk diagnostics distinguish conditions such as `PATCH_NO_HUNK_MATCH` and `PATCH_AMBIGUOUS_HUNK_MATCH` and report the hunk/location without echoing an unbounded patch body. Reads return `{ path, text, bytes }`; writes/patches return compact metadata. For large reads use `startLine`/`endLine` or UTF-8 `offset`/`length`.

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
- `host.elevated` loads project-local capabilities. Prefer an existing catalog capability over rebuilding stable mechanics. `list()` gives summaries, `doc(name)` the contract, and `load(name)` the capability. Inspect `source(name)` or use `register(...)` only when the user explicitly asks to revise/create a capability. For a new capability, first inspect one peer's `list()`/`doc(name)` and copy its contract shape, not implementation. Register with `await host.elevated.register({ name, summary, usageLine, doc, source })`; source is a Host-process ESM factory and bare imports resolve from the Host Node installation's `npm root -g`.
- Elevated capabilities use `routines.*` for executable lowering of stabilized skill fragments. A routine must originate from an admitted reusable skill pattern and may hide ordering, binding, lifecycle, rollback, and invariant enforcement only after those degrees of freedom no longer carry task semantics. `skill()` decides when/why; `routines.*` performs the compiled choreography; direct methods remain mechanism-level primitives.

### Available

{{elevated_catalog}}
