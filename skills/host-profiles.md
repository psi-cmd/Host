# Host profiles

Read this manual before using persistent/admin consoles or advanced execution features. `host.profiles.list()` discovers the execution worlds currently visible to the flow, `host.profiles.get(name)` inspects one entry, and `host.profiles.doc()` (also `host.doc("profiles")`) returns this document.

## Model

A profile is the execution adapter selected by the `on` field. It owns how source reaches an endpoint and how that endpoint interprets the source. SSH, proxies, containers, serial bridges, REPLs, embedded interpreters, and live application runtimes are profile implementations rather than separate Host routing concepts.

Profiles come from three lifetimes:

- Locked built-ins are supplied by Host and cannot be replaced.
- Flow-local profiles are created with `host.profiles.register(name, adapter)` and disappear with that Host flow.
- HostLink-connected profiles are process-wide while their remote execution world remains connected; every flow can discover them with `host.profiles.list()`.
- Authenticated remote Hosts are persistent `kind: "remote-host"` profiles with `readme` and `host_apply` capabilities; they are discovered from the Node CLI login store.

Profile rows expose `capabilities`. Connected interactive profiles also expose `kind` and `language`; shell HostLink profiles expose their shell. A current message-shell client advertises `files-v1` in its handshake and then exposes `read`, `readBytes`, `write`, `writeBytes`, and `patch`; older SHELL clients remain usable for execution but only expose the legacy `write`/`patch` file lowering. `host.environments` remains a compatibility alias for the profile listing.

## Built-ins

- `windows-bash` — native Git Bash. Prefer it for ordinary Windows repository and CLI work when Bash syntax is convenient.
- `windows-pwsh` — native PowerShell 7. Prefer it for Windows-native administration and PowerShell syntax.
- `windows-pwsh-admin` — elevated PowerShell 7, console-only. Read Administrative consoles below before use.
- `wsl-<distro>` — Bash inside the named WSL distribution, for example `wsl-ubuntu`. Use this when the command or filesystem semantics should belong to that Linux guest rather than Windows.

Built-ins lock shell syntax, quoting, cwd conversion, and launcher. Do not pass transport overrides such as `kind`, `distro`, `shell`, or `via` to `host.run`/`host.open`; select the intended profile with `on` instead.

## Running and retaining execution

With ordinary shell profiles, `host.run({ on, cwd?, timeoutMs?, maxOutputChars? }, line)` starts a fresh process each time; its `cd` does not affect later calls. Interactive/direct-execution profiles may instead evaluate in an existing runtime without spawning a process; their state follows that profile's contract. Chain dependent commands in one payload, use a workspace, or keep a console. Independent runs may use `Promise.all`. Run records contain `status` plus a serialized JavaScript `error`: normal process exits, including nonzero statuses, have `error: null`; timeouts have `error.name === "TimeoutError"` and `error.code === "HOST_COMMAND_TIMEOUT"`; spawn, stream, and capture failures retain their JavaScript error name and available system fields. One-shot output may be a tail; inspect `stdoutTruncated`, `stderrTruncated`, or `outputTruncated` and raise `maxOutputChars` when needed.

`host.open({ on, cwd? })` creates a persistent console/session; retain it directly on a top-level `host.ns.*` key. Interactive direct-execution profiles may additionally return a JSON-safe `value` in their run record.

A console exposes readonly profile metadata, accumulated `output`, `lastResult`, and `read() -> { text, truncated }`, which drains unread output. `lastResult` preserves the most recent terminal run record even when its originating apply already timed out. Runs on one console are queued. `close()` drops that console; `await host.close()` drops this flow's user namespace, workspace, retained handles, and local profiles.

`timeout` on `host_apply` is only the apply execution deadline and does not cancel an in-flight console command. Pending admin startup is also preserved; see Administrative consoles below for UAC recovery. If a child itself must stop by a deadline, use an OS-level timeout or leave work on a retained console and poll later. A lone `exit` closes a persistent console; use a child such as `bash -c "exit 7"` when only its status matters.

## Administrative consoles

Read `host.doc("bang")` for the raw-cell grammar and result binding.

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

## Flow-local adapters

`host.profiles.register(name, adapter)` registers one profile for the current Host flow. A profile may implement any of these execution surfaces:

- `oneShot(command, context)` returns `[exe, ...args]` or `{ exe, args?, env?, cwd?, stdin? }` for process-backed one-shot execution.
- `console` supplies `spawn()`, `frame(command, marker)`, optional `init(cwd)`, and optional `end(marker)` for a persistent process-backed REPL.
- `execute(source, context)` directly evaluates source in an already-running execution world and returns `{ status?, stdout?, stderr?, value?, error? }`. Host exposes both `run` and `console` for this form without spawning a process.

`host.profiles.protocols` provides reusable `bash`, `pwsh`, `node`, and `python` framing for process-backed REPLs. `host.profiles.helpers.ssh.bash(...)` and `.pwsh(...)` build SSH-backed adapters from an SSH-config alias or an option object with fields such as `port`, `identityFile`, `proxyJump`, `configFile`, `sshArgs`, `scpExe`, `scpArgs`, and executable overrides. SSH helpers also expose exact-byte file operations, so registered SSH profiles gain `read`, `readBytes`, `write`, `writeBytes`, and `patch`. Exact file payloads use SCP; write operations upload to a same-directory temporary name and finish with a short remote rename command, while remove/rename control commands may use a forced PTY when needed. Binary file bytes are never encoded into shell text.

`host.profiles.helpers.cdp.page(page)` converts a `host.cdp.attach(...)` or `host.cdp.newPage(...)` handle into a flow-local JavaScript execution adapter. It returns an adapter, not a registered profile: register it explicitly with `host.profiles.register(name, adapter)`. Retain the CDP handle directly on a top-level `host.ns.*` key, since capturing it inside an adapter alone does not prevent apply cleanup from closing the connection:

~~~js
host.ns.page = await host.cdp.attach({ index: 0 });
host.profiles.register("chrome-page", host.profiles.helpers.cdp.page(host.ns.page));
host.ns.chrome = await host.open({ on: "chrome-page" });
~~~

Later applies may execute unquoted, multiline page JavaScript with a raw console cell:

~~~text
! host.ns.chrome result
({ title: document.title, buttons: document.querySelectorAll("button").length })
! <EOF>
return result.value;
~~~

The helper uses CDP `Runtime.evaluate` with `replMode`, `awaitPromise`, and `returnByValue`, allowing top-level `await` and `let` re-declaration as in Chrome DevTools Console. The page execution context persists across calls to the same page, while navigation resets page-side bindings. The run's `value` is JSON-serializable when Chrome can provide one; otherwise the CDP result descriptor is returned. The evaluated value is also printed to stdout for unbound bang cells. Browser `console.log` events remain available on the CDP handle (`on`/`readEvents`) but are not translated into per-command stdout. Closing the Host console does not close the CDP page; closing the CDP handle invalidates the adapter.

Flow-local adapters may provide a `fileOps` object implementing `read`, `readBytes`, `write`, `writeBytes`, and `patch`. Host then routes `{ on: profile }` file APIs through that adapter and advertises the matching capabilities. Adapters without `fileOps` remain execution-only.

## Remote Host profiles

From the repository root, run `node scripts/host-remote-login.mjs add host-scnet --url "https://remote.example/mcp?scope=host"`. The CLI performs OAuth login using a temporary localhost callback, validates the remote Host with `README_FIRST` and `host_apply`, and prints its `host.profiles.list()`. To supply an existing bearer token instead, use `--token <token>` or `HOST_REMOTE_TOKEN`. `list` and `remove <name>` manage saved connections. Credentials reside in `.cache/host-remote/hosts.json` (override with `HOST_REMOTE_FILE`).

The local `host.profiles.list()` then includes `host-scnet` with `kind: "remote-host"` and `capabilities: ["readme", "host_apply"]`. These are Host-level capabilities, not shell `run` or `console`; remote Hosts are not exposed as Node REPLs. Use `await host.remote.readme("host-scnet")` or `await host.remote.host_apply("host-scnet", "return host.profiles.list();")`. The latter returns the remote Host's JSON unchanged on success and throws on error. A local Host flow retains its own remote Flow ID and is isolated from other local flows. A remote Host need not be running at the moment of profile discovery; connectivity is checked when used.

Bang shorthand supports remote operations with matched exclamation marks. `!! host-scnet host_apply result` sends everything until `!! <EOF>` unchanged; inside this payload, `! windows-bash run r` and its own `! <EOF>` belong to the remote Host and are not parsed locally. See `host.doc("bang")`. Each Host failure halts the calling apply unless explicitly caught, and its traceback is appended to the local traceback. Shell exit status is still an ordinary run result and is not automatically an apply failure.

## HostLink-connected profiles

A remote HostLink endpoint chooses its profile name. While connected it appears process-wide and cannot be shadowed by a flow-local registration of the same name.

HostLink transport is multiplexed rather than scheduler-owning. Independent logical operations may remain in flight concurrently on one connection; the link correlates messages by request/stream id and does not impose a global execution queue. Ordering is preserved where the logical operation itself requires it, such as bytes within one shell stream. A target runtime may still serialize work because of its own event loop, UI-thread rule, kernel scheduler, or explicit dispatcher.

Shell HostLink profiles carry independent `stream.open` / `stream.data` / `stream.end` / `stream.exit` messages on one WebSocket. Each shell stream owns its complete process tree: POSIX/Python and Darwin-native clients create an isolated process group/session, while Windows PowerShell assigns the child shell to a kill-on-close Job Object. `stream.end`, timeout/cancellation, connection teardown, and normal stream completion therefore terminate descendants as well as the top-level shell; do not assume a background child can intentionally escape a logical HostLink stream. Current bootstraps register with `HOSTLINK/1 SHELL <profile> <shell> files-v1 single-owner-v1`. `files-v1` adds `read`, `readBytes`, `write`, `writeBytes`, and `patch` through a dedicated chunked file channel, with text APIs treated as UTF-8 views over exact bytes. `single-owner-v1` gives same-name shell connections replacement ownership: the newer replacement-aware connection causes Host to send `control.replaced` to the older owner, which performs stream/file cleanup and exits instead of reconnecting; normal network/server loss still reconnects. Once such an owner is connected, an older SHELL client without `single-owner-v1` is rejected rather than allowed to steal the name back. A one-shot run and a retained console therefore occupy different logical streams instead of borrowing the entire connection, and file payloads do not become shell source. The server still accepts legacy `CONNECT` and older SHELL clients during migration; clients without `files-v1` retain legacy `write`/`patch` lowering. Relative paths belong to the remote shell's launch cwd unless a future remote workspace layer says otherwise. Prefer absolute paths when that distinction matters.

Shell file transfers are not cancelled by the Host apply deadline: a large `read`/`writeBytes` keeps running (bounded only by a 60 s no-progress timeout) after the apply that started it fails. While transfers are in flight, the profile row from `host.profiles.list()`/`get()` carries `transfers` (`direction`, `path`, `bytes`, optional `totalBytes`, `startedAt`), and the deadline error names them. Transfers are independent: each uses its own remote temp file and commits by atomic replace, so concurrent calls never interleave, but two writes to one path are last-commit-wins. Check `transfers` before retrying the same path.

Interactive HostLink profiles expose `run` and `console` against an existing language/application execution world. WebSocket execution uses independent `execute` / `result` messages correlated by id, so several requests can be outstanding and results may return out of order. Typical metadata is `kind: "interactive"` plus `language`. They intentionally do not imply shell/file capabilities.

Interactive bootstrap endpoints are:

- `/host-link/exec.js?profile=<name>` — JavaScript realm bootstrap over WebSocket.
- `/host-link/exec.py?profile=<name>` — Python namespace bootstrap over WebSocket using only the standard library.
- `/host-link/exec.wl?profile=<name>` — Wolfram Language kernel bootstrap over the generic HTTPS execution transport.

### JavaScript

The JavaScript bootstrap creates its evaluator in the realm where it is pasted, so remote execution sees the objects and bindings visible there rather than a fresh Node process. Incoming execute messages are dispatched independently instead of being chained behind a link-level Promise queue; asynchronous evaluations may therefore overlap while awaiting timers, network, or host APIs. The JavaScript event loop still determines actual execution interleaving. Network reconnect retains that evaluator while the realm remains alive; destroying the realm, such as a page reload, removes the profile.

## Cached profile helpers

Interactive HostLink profiles automatically look for a cached helper before their first user command. The helper key is the first component of the profile name, so `feishu-js` maps to `.cache/profile/feishu/`; when `.cache/profile/feishu/helper.js` exists, Host injects it once per connection before executing the user's source. Profiles without a matching cached helper are unchanged. `await host.profiles.inject(name, options?)` remains the explicit repair/reload path rather than the normal startup path.

A cached helper entry is a function expression receiving `{ cache, helper, profile }`. It may install durable objects into the connected execution realm and return `{ cache, value }`; Host atomically writes the returned `cache` to `state.json`. Passing `source` to `host.profiles.inject(...)` replaces the cached helper implementation before injection; omitting `source` reuses the disk copy. Explicit injection bypasses the automatic preflight so a broken helper can be repaired on the same live connection.

If automatic injection fails, Host blocks the pending user command instead of running it in a half-initialized runtime. The returned `PROFILE_HELPER_AUTO_INJECT` error points the agent to the previous `helper.js` and `state.json`, includes a bounded snapshot of prior resolver state, and instructs it to repair from that implementation rather than rediscovering the integration from scratch. A failed automatic attempt is not latched permanently: after the cached helper is repaired, the next command retries it.

Treat the state as a fast-path cache rather than the helper's source of truth. Runtime-specific helpers should retain enough locator knowledge to rediscover their underlying APIs when cached paths fail. When relocation admits near matches, prefer scored candidate evidence plus a final structural/behavioral validation over exact source hashes alone; persist the selected path, confidence, evidence, and a compact fingerprint for subsequent fast validation.

### Python and embedded applications

The Python bootstrap captures the current `globals()`/`locals()` and exposes `__hostlink__` for diagnostics. The network receiver runs on one daemon thread, but each execute message is dispatched to its own worker thread by default (`execution_mode: "concurrent-worker-threads"`), so HostLink itself does not serialize independent requests. stdout/stderr capture is thread-local so concurrent runs do not steal each other's output. Embedded applications whose APIs require their UI/main thread may define `__hostlink_dispatch__(callback)` before bootstrap or install an equivalent dispatcher after entry. That dispatcher becomes the execution world's scheduler boundary and may deliberately serialize callbacks if the host requires it.

This is the intended pattern for runtimes such as IDAPython, PyMOL, Blender, or Houdini: HostLink gets into the existing Python world first, then that world discovers and installs the host application's legal scheduler edge.

### Wolfram Language

The Wolfram bootstrap captures `$Context` and `$ContextPath`, keeps assignments in the same kernel, and returns non-JSON exact/held results as tagged `InputForm` expressions rather than numerically lowering them for transport. Its generic HTTP HostLink transport maintains four long-poll lanes by default, so more than one execute request can be delivered without a link-level queue. Wolfram's own callback/kernel scheduler still decides whether those evaluations actually overlap or execute serially. Its diagnostic handle is `$HostLink`; `$HostLink["state"][]` reports the current `pollLanes` count.

For a long-lived profile, prefer a persistent Wolfram kernel/package execution context. In Mathematica, running the bootstrap as a package has proven more reliable than evaluating it as an ordinary Notebook cell because Notebook/FrontEnd asynchronous-task scheduling can stop advancing the transport lifecycle after cell evaluation. Treat direct Notebook-cell attachment as non-canonical unless the task specifically requires FrontEnd/Notebook state.

## Discovery before invention

Before creating a new adapter, inspect `host.profiles.list()` and `host.profiles.get(name)`. A connected profile may already represent the application or runtime you need. Only register a new flow-local adapter when the existing execution worlds do not provide the required semantics.
