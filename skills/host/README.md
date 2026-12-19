# Host console

Call `README_FIRST()` once to allocate a flow, then pass its exact returned `id` to every `host_apply({id,edit,timeout?})`. Call README again only when Host or a handoff/subtask contract requires re-orientation. An unchanged repeat returns only the pinned section; a changed effective startup manual returns the full startup text.

`edit` is fresh JavaScript with `host` and `console` in scope. There is no direct `fs` or `fetch`. Return a value or use `console.log`. Omitting `id` from an apply is a low-level/test path that allocates a separate flow without a README receipt.

This manual is complete for running commands, consoles, files, and results. Everything else is read on demand:

- Host subsystems: `host.doc(topic)` (index below).
- Capabilities: `host.elevated.doc(name)`; a loaded capability may also offer `skill()` for workflow guidance.
- Nested MCP servers: their own `README_FIRST` (see Coordination below).
- Remote Hosts: `await host.remote.readme(name)`.

## Pinned invariants

- Reuse the flow id (`host.id`); each apply is fresh JavaScript.
- Retain live handles directly on top-level `host.ns.*`; nested or unretained handles close at cleanup. Do not overwrite the reserved `host.ns.console`, `host.ns.workspace`, or `host.ns.mcp`.
- Every launch needs an explicit `on` profile. `host.run` is one-shot.
- Raw cells start in column 1 and end with a same-depth EOF (`! <EOF>`, `!! <EOF>`, etc.). Prefer raw `patch`/`write` for source edits; do not base64-wrap source to avoid quoting.
- Await asynchronous operations. A command's `error: null` does not imply exit success: inspect `status` too. Diagnose apply failures using `code` and `traceback`; bound large output with `.seek(...)`.
- An apply deadline does not stop an in-flight console command: inspect its state before retrying side effects. `setTimeout`/`clearTimeout` are apply-scoped; pending timers are cancelled when the apply ends, so they cannot schedule later work.
- Before first use of a subsystem, read its topic unless that document is already in context. Familiarity with the underlying library does not replace Host's contract.

## Compose operations in one apply

When several related operations can run through Host, compose them in one `host_apply`. Use JavaScript to pass results between steps, branch on outcomes, and filter or aggregate data without sending intermediate results back to the caller.

- **Dependent steps:** `await` each step before using its result. Check that it succeeded before starting work that depends on it.
- **Independent operations:** use `Promise.allSettled()` when you need every outcome. Return a labeled result for each operation so successes remain visible alongside failures.
- **Check operation results:** a fulfilled promise means the operation returned a value, not that it succeeded. For `host.run`, check both `status` and `error`. The apply itself can succeed while individual operations fail.
- **Return only what the caller needs next:** summarize results in the script and use `.seek(...)` to include relevant excerpts from large outputs. Return full output only when it is needed.

## Choose the UI surface

For native Windows UI inspection and interaction, prefer the built-in surfaces before writing PowerShell UI Automation, Win32 P/Invoke, PyAutoGUI, or screenshot scripts. Use an application API or execution profile instead when the task concerns application data rather than UI interaction; use CDP or Playwright for web pages. Read host.doc("automation") for selectors, input mechanisms and working examples.

Start with window discovery:

~~~js
return await host.gui.windows();
~~~

Use host.desktop for goal-oriented interaction, or host.gui for explicit UIA, posted messages, physical input and capture. Use custom lower-level code only when the built-in surface lacks the required capability or cannot satisfy the task.

## Run a command

Check `host.profiles.list()` for the built-ins available on this machine.

- Native Bash uses POSIX paths. On Linux select the listed distribution profile (e.g. `ubuntu-bash`, `debian-bash`, or `linux-bash` if unidentified). On macOS use `macos-bash`. Check `platform`, `arch` and, when available, `distro` and `version` before choosing system-specific commands.
- `windows-bash` — Git Bash; ordinary Windows repository and CLI work.
- `windows-pwsh` — PowerShell 7; Windows-native administration and PowerShell syntax.
- `wsl-<distro>` — Bash in that WSL guest (e.g. `wsl-ubuntu`) when Linux command or filesystem semantics are wanted.
- `windows-pwsh-admin` — elevated PowerShell 7, console-only with raw bang commands. Read `host.doc("profiles")` before first use; if an apply ends with `waiting for UAC`, approve the existing prompt and repeat the same `host.open(...)` on the same flow instead of requesting a second elevation.

`host.profiles.list()` also shows HostLink-connected machines and runtimes, flow-local adapters, and authenticated remote Hosts (`kind: "remote-host"`); read `host.doc("profiles")` before using those. A built-in this machine cannot provide (no Git Bash or PowerShell 7) is listed with `available: false`, a `reason` and an install `hint`, and using it fails with `PROFILE_UNAVAILABLE`. There is no default profile or `shell` alias, and built-ins lock their shell, quoting, cwd conversion, and launcher: select a profile with `on` rather than passing `kind`, `distro`, `shell`, or `via`.

~~~js
const r = await host.run({ on: "windows-pwsh" }, "Get-Location");
return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error };
~~~

For multiline or quoting-heavy payloads, use a raw cell (grammar in `host.doc("bang")`):

~~~text
! windows-pwsh run r
$path = 'C:\Program Files'
Get-ChildItem -LiteralPath $path | Select-Object -First 3
! <EOF>
return r.stdout;
~~~

`host.run({ on, cwd?, timeoutMs?, maxOutputChars? }, line)` starts a fresh process each time on ordinary shell profiles: a `cd` or shell variable does not survive to the next run. Put dependent commands in one payload, set the workspace, or use a console. To batch independent runs and report partial failures, see [Compose operations in one apply](#compose-operations-in-one-apply). Interactive/direct-execution profiles may instead evaluate in an existing runtime and return a JSON-safe `value`; follow their profile contract for state.

A run record has `status` plus a serialized `error`. Normal exits, including nonzero statuses, have `error: null`; a timeout has `error.code === "HOST_COMMAND_TIMEOUT"`; spawn, stream, and capture failures keep their JavaScript error name and system fields. Output can be a tail: check `stdoutTruncated`, `stderrTruncated`, or `outputTruncated` before treating it as complete, and raise `maxOutputChars` when needed.

## Consoles

`host.ns.dev = await host.open({ on, cwd? })` creates a persistent console; retain it directly on a top-level `host.ns.*` key. `host.ns.console` is this flow's default console.

A console exposes its profile metadata, accumulated `output`, `lastResult`, and `read() -> { text, truncated }`, which drains unread output. Runs on one console are queued, so separate calls to it do not run in parallel. `lastResult` keeps the most recent finished run record even when the apply that started it already timed out: after a deadline, check `lastResult` and `read()` before rerunning. If a child itself must stop by a deadline, give it an OS-level timeout. A lone `exit` closes the console; use a child such as `bash -c "exit 7"` when only its status matters.

`host.list()` lists this flow's open consoles and sessions. `close()` drops one console; `await host.close()` drops the flow's whole namespace, workspace, retained handles, and local profiles.

## Read and edit files

Set `host.workspace.set({on,cwd})` before using relative paths; built-in execution profiles inherit it unless given their own cwd. Realm workspaces are pinned and expose only `get()`.

~~~js
host.workspace.set({ on: "windows-pwsh", cwd: "C:/work/project" });
const file = await host.read("README.md");
return file.text.seek("setup", { maxChars: 2000 });
~~~

Use raw `patch` for source edits and raw `write` to create or replace a whole file, with the literal body; do not reach for base64, rewrite scripts, or shell redirection merely to avoid quoting. `host.patch` / `host.replace` fit edits that are already naturally structured. `write` replaces the whole file; `replace` requires one exact match unless `replaceAll` is requested; a V4A `patch` preflights every hunk and changes nothing if any hunk fails. Reads return `{ path, text, bytes }`; `host.readBytes` / `host.writeBytes` are the byte APIs. Read `host.doc("files")` for profile routing, read projection, and hunk diagnostics.

### Choose the search surface

- Within a known repository/tree, use `rg`, file lookup, and targeted reads for exact text or symbol occurrences.
- For structural navigation, ownership/dependencies, impact, or multi-hop reasoning in a repository already admitted to GitNexus, prefer its repo-bound `query` / `context` / `impact` / `trace`, then read source for implementation detail. Do not follow a successful structural query with precautionary `rg`; use exact search when exhaustive occurrences/absence matter or the evidence suggests a concrete missing token. Consult the capability's `skill()` before admitting a repository for sustained structural work.
- Outside a known tree, use indexed discovery instead of recursive whole-machine scans: Windows `es.exe` for filenames and `ATGUI.ps1` for file contents; WSL `locate` for filenames.

## Results

Results carry the flow `id`, returned `value`, and any logs, mail, or errors. A failed apply includes a stable `code` and a bounded operation `traceback` showing completed, failed, and in-flight operations; branch on the code, not the message text. Failure does not roll back earlier side effects. The history row's `apis` list is only a static source index, not evidence of which operation failed.

Every string has `seek(patterns, {maxChars?})`: use it on large files, logs, and outputs instead of returning them whole. It projects bounded matching context, not exhaustive search results. For media use `host.observe.image(...)` / `host.observe.audio(...)` and never return raw buffers or base64 (`host.doc("observe")`). For local screenshot text and pixel word boxes use `await host.ocr(image, { language? })` (`host.doc("ocr")`).

## Coordination and automation boundaries

These rules affect the next action even before you need a subsystem's full API reference:

- **Mail and wake:** `host.message(targetId,text)` confirms queuing, not that an agent has read or acted on the message. Receiving applies claim queued mail once, in order; persistent history can be read again. Listeners notify without consuming mail, and the one-shot post-apply hook is cancelled if a later apply consumes it first. Agent wake needs a provider-managed receiver and the appropriate subscriptions; queued mail alone does not configure them. Self and managed-child receivers have different binding paths: read `host.doc("messaging")` and the provider's capability document before configuring listeners, receivers, or handoff.
- **Tasks:** await every `host.task.*` operation. `peek` is a compact index; use `get` for side-effect-free full text, or `pick` to atomically claim and receive full text before doing work. `timedOut` is only an observation: Host does not release or reassign that claim. Read `host.doc("tasks")` before task coordination.
- **Browser and GUI:** retain the root browser for persistence; browser launch defaults headless; to show a shared profile for sign-in, relaunch it with `headless: false, switchMode: true`, which restarts it in place and closes its old pages. Closing a CDP handle does not close its tab; destroying the target requires an explicit CDP close command. `host.desktop` may use semantic, posted-message, visual, and physical fallbacks; `host.gui` uses the requested mechanism without silently switching. Message delivery alone is not verified semantic success. Read `host.doc("automation")` before choosing the surface or managing targets.
- **Frida:** when an existing owner publishes a control endpoint, pass that address explicitly to list/attach. Plain local `attach(pid)` can inject a second agent whose hooks/patches collide with the owner's. Host neither detects the owner nor falls back to local injection when an address is supplied. Read `host.doc("frida")` before attaching or patching; owner-specific discovery belongs in its capability document.
- **Nested MCP:** inspect `host.ns.mcp["server-name"].list()` and call the nested server's `README_FIRST` before other tools if it exposes one. The outer Host receipt does not satisfy that server's latch. Read `host.doc("mcp")` before nested calls.

## Core documentation index

Read the relevant document before first use of that subsystem when it is not already in context; do not reread it on every apply or preload unrelated topics. `host.doc()` also returns this index.

{{host_doc_index}}

## Elevated capabilities

Prefer an existing capability from the generated catalog below for domain work. Read `host.elevated.doc(name)`, then `await host.elevated.load(name)`; use its `skill()` when it supplies workflow guidance. `host.elevated.list()` can refresh the catalog during a flow. Detailed contracts and recovery policies belong in the capability's document.

Calling `load(name, opts)` again reloads/refreshes the capability: use the newly returned object. Retain live capability handles directly on `host.ns` when they must survive an apply. Inspect `source(name)` or use `register(...)` only when the user explicitly asks to revise/create a capability; ordinary use or troubleshooting does not grant capability-authoring scope. Read `host.doc("elevated")` before authoring or changing lifecycle behavior.

### Available

{{elevated_catalog}}
