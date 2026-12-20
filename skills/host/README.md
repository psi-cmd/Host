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
- `timeout` limits the foreground wait (25 s default, 30 s maximum). A running `execution` means the **entire edit continues**. Never resubmit it to get the result. On the same flow use `return await host.execution.wait("ID", {ms: 5000})`. The `background` line shows outstanding work. See `host.doc("runtime")` for trace, results, key conflicts and cancellation.
- Await work that must finish. `setTimeout`/`clearTimeout` last only until the script settles, even when it runs in the background.
- Before first use of a subsystem, read its topic unless that document is already in context. Familiarity with the underlying library does not replace Host's contract.

## Compose operations in one apply

When several related operations can run through Host, compose them in one `host_apply`. Use JavaScript to pass results between steps, branch on outcomes, and filter or aggregate data without sending intermediate results back to the caller.

- **Dependent steps:** `await` each step before using its result. Check that it succeeded before starting work that depends on it.
- **Independent operations:** use `Promise.allSettled()` when you need every outcome. Return a labeled result for each operation so successes remain visible alongside failures.
- **Check operation results:** a fulfilled promise means the operation returned a value, not that it succeeded. For `host.run`, check both `status` and `error`. The apply itself can succeed while individual operations fail.
- **Return only what the caller needs next:** summarize results in the script and use `.seek(...)` to include relevant excerpts from large outputs. Return full output only when it is needed.

{{#host_gui}}## Choose the UI surface

For native Windows UI inspection and interaction, prefer the built-in surfaces before writing PowerShell UI Automation, Win32 P/Invoke, PyAutoGUI, or screenshot scripts. Use an application API or execution profile instead when the task concerns application data rather than UI interaction; use CDP or Playwright for web pages. Read host.doc("automation") for selectors, input mechanisms and working examples.

Start with window discovery:

~~~js
return await host.gui.windows();
~~~

Use host.desktop for goal-oriented interaction, or host.gui for explicit UIA, posted messages, physical input and capture. Use custom lower-level code only when the built-in surface lacks the required capability or cannot satisfy the task.

{{/host_gui}}## Run a command

{{host_profiles}}

`host.profiles.list()` also shows HostLink-connected machines and runtimes, flow-local adapters, and authenticated remote Hosts (`kind: "remote-host"`); read `host.doc("profiles")` before using those. A built-in this machine cannot provide is listed with `available: false`, a `reason` and an install `hint`, and using it fails with `PROFILE_UNAVAILABLE`. There is no default profile or `shell` alias, and built-ins lock their shell, quoting, cwd conversion, and launcher: select a profile with `on` rather than passing `kind`, `distro`, `shell`, or `via`.

{{#host_shell}}~~~js
const r = await host.run({ on: "{{host_shell}}" }, "{{host_pwd}}");
return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error };
~~~

For multiline or quoting-heavy payloads, use a raw cell (grammar in `host.doc("bang")`):

~~~text
! {{host_shell}} run r
{{host_listing}}
! <EOF>
return r.stdout;
~~~

{{/host_shell}}`host.run({ on, cwd?, timeoutMs?, maxOutputChars? }, line)` starts a fresh process each time on ordinary shell profiles: a `cd` or shell variable does not survive to the next run. Put dependent commands in one payload, set the workspace, or use a console. To batch independent runs and report partial failures, see [Compose operations in one apply](#compose-operations-in-one-apply). Interactive/direct-execution profiles may instead evaluate in an existing runtime and return a JSON-safe `value`; follow their profile contract for state.

A run record has `status` plus a serialized `error`. Normal exits, including nonzero statuses, have `error: null`; a timeout has `error.code === "HOST_COMMAND_TIMEOUT"`; spawn, stream, and capture failures keep their JavaScript error name and system fields. Output can be a tail: check `stdoutTruncated`, `stderrTruncated`, or `outputTruncated` before treating it as complete, and raise `maxOutputChars` when needed.

## Consoles

`host.ns.dev = await host.open({ on, cwd? })` creates a persistent console; retain it directly on a top-level `host.ns.*` key. `host.ns.console` is this flow's default console.

A console exposes its profile metadata, accumulated `output`, `lastResult`, and `read() -> { text, truncated }`, which drains unread output. Runs on one console are queued, so separate calls to it do not run in parallel. `lastResult` keeps the most recent finished run record. Check `lastResult` and `read()` before rerunning. If a child itself must stop by a deadline, give it an OS-level timeout. A lone `exit` closes the console; use a child such as `bash -c "exit 7"` when only its status matters.

`host.list()` lists this flow's open consoles and sessions. `close()` drops one console; `await host.close()` drops the flow's whole namespace, workspace, retained handles, and local profiles.

## Read and edit files

Set `host.workspace.set({on,cwd})` before using relative paths; built-in execution profiles inherit it unless given their own cwd.

{{#host_shell}}~~~js
host.workspace.set({ on: "{{host_shell}}", cwd: "{{host_workspace}}" });
const file = await host.read("README.md");
return file.text.seek("setup", { maxChars: 2000 });
~~~

{{/host_shell}}Use raw `patch` for source edits and raw `write` to create or replace a whole file, with the literal body; do not reach for base64, rewrite scripts, or shell redirection merely to avoid quoting. `host.patch` / `host.replace` fit edits that are already naturally structured. `write` replaces the whole file; `replace` requires one exact match unless `replaceAll` is requested; a V4A `patch` preflights every hunk and changes nothing if any hunk fails. Reads return `{ path, text, bytes }`; `host.readBytes` / `host.writeBytes` are the byte APIs. Read `host.doc("files")` for profile routing, read projection, and hunk diagnostics.

### Choose the search surface

- Within a known repository/tree, use `rg`, file lookup, and targeted reads for exact text or symbol occurrences.
- For structural navigation, ownership, impact or multi-hop reasoning in a repository already admitted to GitNexus, use its repo-bound `query`, `context`, `impact` or `trace` when available. Read the source for implementation details. Use exact search for exhaustive matches or when the evidence points to a missing token. Consult the capability's `skill()` before admitting a repository for sustained structural work.
- Outside a known tree, prefer indexed discovery to recursive whole-machine scans.{{#host_windows}} Use `es.exe` for filenames and `ATGUI.ps1` for contents when installed.{{/host_windows}}{{#host_wsl}} Within WSL, use `locate` when indexed.{{/host_wsl}}

## Results

Results carry the flow `id`, returned `value`, and any logs, mail, or errors. A failed apply includes a stable `code` and a bounded operation `traceback` showing completed, failed, and in-flight operations; branch on the code, not the message text. Failure does not roll back earlier side effects. The history row's `apis` list is only a static source index, not evidence of which operation failed.

Every string has `seek(patterns, {maxChars?})`: use it on large files, logs, and outputs instead of returning them whole. It projects bounded matching context, not exhaustive search results. For media use `host.observe.image(...)` / `host.observe.audio(...)` and never return raw buffers or base64 (`host.doc("observe")`).{{#host_ocr}} For local screenshot text and pixel word boxes use `await host.ocr(image, { language? })` (`host.doc("ocr")`).{{/host_ocr}}

{{host_missing}}
## Coordination and automation boundaries

These rules affect the next action even before you need a subsystem's full API reference:

- **Mail and wake:** `host.message(targetId,text)` confirms queuing, not that an agent has read or acted on the message. Receiving applies claim queued mail once, in order; persistent history can be read again. Listeners notify without consuming mail, and the one-shot post-apply hook is cancelled if a later apply consumes it first. Agent wake needs a provider-managed receiver and the appropriate subscriptions; queued mail alone does not configure them. Self and managed-child receivers have different binding paths: read `host.doc("messaging")` and the provider's capability document before configuring listeners, receivers, or handoff.
- **Tasks:** await every `host.task.*` operation. `peek` is a compact index; use `get` for side-effect-free full text, or `pick` to atomically claim and receive full text before doing work. `timedOut` is only an observation: Host does not release or reassign that claim. Read `host.doc("tasks")` before task coordination.
- **Browser{{#host_gui}} and GUI{{/host_gui}}:** retain the root browser for persistence; browser launch defaults headless; to show a shared profile for sign-in, relaunch it with `headless: false, switchMode: true`, which restarts it in place and closes its old pages. Closing a CDP handle does not close its tab; destroying the target requires an explicit CDP close command.{{#host_gui}} `host.desktop` may use semantic, posted-message, visual, and physical fallbacks; `host.gui` uses the requested mechanism without silently switching. Message delivery alone is not verified semantic success.{{/host_gui}} Read `host.doc("automation")` before choosing the surface or managing targets.
{{#host_frida}}- **Frida:** when an existing owner publishes a control endpoint, pass that address explicitly to list/attach. Plain local `attach(pid)` can inject a second agent whose hooks/patches collide with the owner's. Host neither detects the owner nor falls back to local injection when an address is supplied. Read `host.doc("frida")` before attaching or patching; owner-specific discovery belongs in its capability document.
{{/host_frida}}- **Nested MCP:** inspect `host.ns.mcp["server-name"].list()` and call the nested server's `README_FIRST` before other tools if it exposes one. The outer Host receipt does not satisfy that server's latch. Read `host.doc("mcp")` before nested calls.

## Core documentation index

Read the relevant document before first use of that subsystem when it is not already in context; do not reread it on every apply or preload unrelated topics. `host.doc()` also returns this index.

{{host_doc_index}}

## Elevated capabilities

Prefer an existing capability from the generated catalog below for domain work. Read `host.elevated.doc(name)`, then `await host.elevated.load(name)`; use its `skill()` when it supplies workflow guidance. `host.elevated.list()` can refresh the catalog during a flow. Detailed contracts and recovery policies belong in the capability's document.

Calling `load(name, opts)` again reloads/refreshes the capability: use the newly returned object. Retain live capability handles directly on `host.ns` when they must survive an apply. Inspect `source(name)` or use `register(...)` only when the user explicitly asks to revise/create a capability; ordinary use or troubleshooting does not grant capability-authoring scope. Read `host.doc("elevated")` before authoring or changing lifecycle behavior.

### Installed

Check `host.elevated.list()` for current readiness, including connected profiles.

{{elevated_catalog}}
