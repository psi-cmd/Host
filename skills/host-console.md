# Host console

Call `README_FIRST()` once to allocate a flow, then pass its exact returned `id` to every `host_apply({id,edit,timeout?})`. Optionally call `README_FIRST({task:"..."})` to have a Decision model select and inline additional Host topic or elevated-capability documents (Google Decision 1 by default, OpenAI optional; requires its provider API key; the base manual is always included). During execution, `await host.routeDocs(task)` can select more documents; otherwise use `host.doc(topic)` or `host.elevated.doc(name)` directly. Call README again only when Host or a handoff/subtask contract requires re-orientation. An unchanged repeat returns only the pinned section; a changed effective startup manual returns the full startup text. Topic documents are read on demand.

`edit` is fresh JavaScript with `host` and `console` in scope. There is no direct `fs` or `fetch`. Return a value or use `console.log`. Do not call `GET_FUNCTION_SCHEMA` for this mount. Omitting `id` from an apply is a low-level/test path that allocates a separate flow without a README receipt.

## Pinned invariants

- Reuse the flow id (`host.id`); each apply is fresh JavaScript.
- Retain live handles directly on top-level `host.ns.*`; nested or unretained handles close at cleanup.
- Every launch needs an explicit `on` profile. `host.run` is one-shot.
- Raw cells start in column 1 and end with a same-depth EOF (`! <EOF>`, `!! <EOF>`, etc.). Prefer raw `patch`/`write` for source edits; do not base64-wrap source to avoid quoting.
- Await asynchronous operations. A command's `error: null` does not imply exit success: inspect `status` too. Diagnose apply failures using `code` and `traceback`; bound large output with `.seek(...)`.
- An apply deadline does not stop an in-flight console command. Inspect its state before retrying side effects. Apply-scoped timers cannot schedule work after the apply ends.
- Before first use of a subsystem, read its relevant topic below unless that document is already in context. Familiarity with the underlying library does not replace Host's contract. Capabilities have `host.elevated.doc(name)`.

## Run a command

Built-ins: `windows-bash` (Git Bash), `windows-pwsh` (PowerShell 7), `wsl-<distro>` (guest Bash). Discover available profiles with `host.profiles.list()`. There is no default profile or `shell` alias.

~~~js
const r = await host.run({ on: "windows-pwsh" }, "Get-Location");
return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error };
~~~

For multiline or quoting-heavy payloads, use a raw cell:

~~~text
! windows-pwsh run r
$path = 'C:\Program Files'
Get-ChildItem -LiteralPath $path | Select-Object -First 3
! <EOF>
return r.stdout;
~~~

With ordinary shell profiles, `host.run` starts a fresh process each time: a `cd` or shell variable does not survive to the next run. Put dependent commands in one payload, set the workspace, or use `await host.open({on})` and retain the console directly on `host.ns`. Interactive/direct-execution profiles may reuse an existing runtime; follow their profile contract for state. Batch independent runs with `Promise.all`; runs on the same persistent console are queued, so separate calls to it do not run in parallel.

Inspect both `status` and `error`. Normal process exits, including nonzero statuses, have `error: null`. Output can be a tail: check `stdoutTruncated`, `stderrTruncated`, or `outputTruncated` before treating it as complete. Read `host.profiles.doc()` for run options and before using consoles, SSH, custom adapters, or HostLink.

`windows-pwsh-admin` is console-only and requires raw bang commands. Read the profile document for its UAC binding procedure. If an apply ends with `waiting for UAC`, approve the existing prompt and repeat the `host.open(...)` binding on the same flow; pending startup is preserved. Do not request a second elevation.

Authenticated remote Hosts are listed as `kind: "remote-host"` profiles with `readme` and `host_apply` capabilities. Add one via `node scripts/host-remote-login.mjs add host-b --url "https://example/mcp?scope=host"`, then use `await host.remote.host_apply("host-b", source)` or `!! host-b host_apply result` through `!! <EOF>`. A remote failure throws and its traceback is included in the outer Host error. Read `host.doc("profiles")` and `host.doc("bang")` for details.

Raw cells are recognized at column 1 before JavaScript parsing, even inside comments or template strings. An unbound `run` or `console` cell emits a bounded result summary; bind its result when later JavaScript needs the full record. For a missing `! <EOF>` on an otherwise complete long cell, retry the complete cell once before splitting it into many writes. Read `host.doc("bang")` before composing raw file edits or console bindings.

## Read and edit files

Set `host.workspace.set({on,cwd})` before using relative paths; built-in execution profiles inherit it unless given their own cwd. Realm workspaces are pinned and expose only `get()`.

~~~js
host.workspace.set({ on: "windows-pwsh", cwd: "C:/work/project" });
const file = await host.read("README.md");
return file.text.seek("setup", { maxChars: 2000 });
~~~

Prefer raw `patch` for source edits and raw `write` for creating or replacing a whole file. Do not default to rewrite scripts, shell redirection, or base64 merely to avoid quoting. `host.patch` / `host.replace` are appropriate when the edit is already naturally structured or clearly simpler. `write` replaces the whole file; `replace` requires one exact match unless `replaceAll` is requested; a V4A patch preflights all hunks and changes nothing if any hunk fails.

Read `host.doc("files")` for routing, hunk diagnostics, and byte APIs. Custom execution adapters expose only their declared file capabilities; do not assume shared filesystems or automatic path translation. Do not overwrite reserved `host.ns.console`, `host.ns.workspace`, or `host.ns.mcp`.

### Choose the search surface

- Within a known repository/tree, use `rg`, file lookup, and targeted reads for exact text or symbol occurrences.
- For structural navigation, ownership/dependencies, impact, or multi-hop reasoning in a repository already admitted to GitNexus, prefer its repo-bound `query` / `context` / `impact` / `trace`, then read source for implementation detail. Do not follow a successful structural query with precautionary `rg`; use exact search when exhaustive occurrences/absence matter or the evidence suggests a concrete missing token. Consult the capability's `skill()` before admitting a repository for sustained structural work.
- Outside a known tree, use indexed discovery instead of recursive whole-machine scans: Windows `es.exe` for filenames and `ATGUI.ps1` for file contents; WSL `locate` for filenames.

## Results and documentation

Results carry the flow `id`, returned `value`, and any logs, mail, or errors. A failed apply includes a stable `code` and a bounded operation `traceback` showing completed, failed, and in-flight operations. Use those to decide what can be retried; failure does not roll back earlier side effects. The history row's `apis` list is only a static source index, not evidence of which operation failed.

The apply deadline does not itself stop an in-flight console command. Inspect the retained console's output and `lastResult` before rerunning it; `read()` drains unread output. If the child must stop at a deadline, arrange an OS-level timeout. `await host.close()` clears the flow's namespace, workspace, retained handles, and local profiles; it is not just a console close.

`setTimeout` / `clearTimeout` are apply-scoped: awaited timers work, but pending timers are cancelled when the apply ends. Do not use an un-awaited timer to schedule future background work.

Use `seek(patterns, {maxChars?})` on large strings instead of returning entire files/logs. It projects bounded matching context, not exhaustive search results. Use `host.observe.image(...)` / `host.observe.audio(...)` for media; do not return raw buffers or base64. Their JSON stub is not the image/audio itself: inline mode emits sibling media blocks; handle mode requires the direct Host `media({ids})` tool to retrieve the content. For local screenshot text and pixel word boxes use `await host.ocr(image, { language? })` (see `host.doc("ocr")`).

## Coordination and automation boundaries

These rules affect the next action even before you need a subsystem's full API reference:

- **Mail and wake:** `host.message(targetId,text)` confirms queuing, not that an agent has read or acted on the message. Receiving applies claim queued mail once, in order; persistent history can be read again. Listeners notify without consuming mail, and the one-shot post-apply hook is cancelled if a later apply consumes it first. Agent wake needs a provider-managed receiver and the appropriate subscriptions; queued mail alone does not configure them. Self and managed-child receivers have different binding paths: read `host.doc("messaging")` and the provider's capability document before configuring listeners, receivers, or handoff.
- **Tasks:** await every `host.task.*` operation. `peek` is a compact index; use `get` for side-effect-free full text, or `pick` to atomically claim and receive full text before doing work. `timedOut` is only an observation: Host does not release or reassign that claim. Read `host.doc("tasks")` before task coordination.
- **Browser and GUI:** retain the root browser for persistence; browser launch defaults headless, so request visibility when needed. Closing a CDP handle does not close its tab; destroying the target requires an explicit CDP close command. `host.desktop` may use semantic, posted-message, visual, and physical fallbacks; `host.gui` uses the requested mechanism without silently switching. Message delivery alone is not verified semantic success. Read `host.doc("automation")` before choosing the surface or managing targets.
- **Frida:** when an existing owner publishes a control endpoint, pass that address explicitly to list/attach. Plain local `attach(pid)` can inject a second agent whose hooks/patches collide with the owner's. Host neither detects the owner nor falls back to local injection when an address is supplied. Read `host.doc("frida")` before attaching or patching; owner-specific discovery belongs in its capability document.
- **Nested MCP:** inspect `host.ns.mcp["server-name"].list()` and call the nested server's `README_FIRST` before other tools if it exposes one. The outer Host receipt does not satisfy that server's latch. Read `host.doc("mcp")` before nested calls.

## Core documentation index

The topic index is listed here so you can choose directly. Read the relevant document before first use of that subsystem when it is not already in context; do not reread it on every apply or preload unrelated topics. The rules above guide selection and prevent common wrong assumptions; the documents supply full contracts. `host.doc()` also returns this index.

- `host.doc("runtime")` — state, timers, failure traces, and output projection.
- `host.doc("profiles")` / `host.profiles.doc()` — execution profiles, consoles, UAC, SSH, and HostLink.
- `host.doc("bang")` - raw run/console/write/patch/readme/host_apply grammar and nested delimiters.
- `host.doc("files")` — workspace routing, text/bytes, patches, and source discovery.
- `host.doc("messaging")` — peer mail, history, listeners, and Self provider binding.
- `host.doc("tasks")` — persistent work, claims, reports, threads, and timeout observation.
- `host.doc("observe")` — images/audio and inline versus media-handle transport.
- `host.doc("ocr")` — Windows native OCR, image inputs, recognized text and pixel coordinates.
- `host.doc("automation")` — browser, CDP, desktop, and GUI handle semantics.
- `host.doc("frida")` — native sessions, control endpoints, byte results, and probes.
- `host.doc("mcp")` — configured nested MCP clients and their README latch.
- `host.doc("elevated")` — capability loading, authoring, factories, and routines.
- `host.doc("attach")` — operator Node REPL attachment and detach lifecycle.

## Elevated capabilities

Prefer an existing capability from the generated catalog below for domain work. Read `host.elevated.doc(name)`, then `await host.elevated.load(name)`; use its `skill()` when it supplies workflow guidance. `host.elevated.list()` can refresh the catalog during a flow. Detailed contracts and recovery policies belong in the capability's document.

Calling `load(name, opts)` again reloads/refreshes the capability: use the newly returned object. Retain live capability handles directly on `host.ns` when they must survive an apply. Inspect `source(name)` or use `register(...)` only when the user explicitly asks to revise/create a capability; ordinary use or troubleshooting does not grant capability-authoring scope. Read `host.doc("elevated")` before authoring or changing lifecycle behavior. `remove(name)` is not an unregister/delete API.

DO NOT use `codex exec` to create subagent, use `host.elevated.load("chatgpt")` instead !!

### Available

{{elevated_catalog}}
