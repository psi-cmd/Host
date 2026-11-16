# Host console

Call `README_FIRST()` once to allocate a flow, then pass its exact returned `id` to every `host_apply({id,edit,timeout?})`. Call README again only when Host or a handoff/subtask contract requires re-orientation. An unchanged repeat returns only the pinned section; a changed effective startup manual returns the full startup text. Topic documents are read on demand.

`edit` is fresh JavaScript with `host` and `console` in scope. There is no direct `fs` or `fetch`. Return a value or use `console.log`. Do not call `GET_FUNCTION_SCHEMA` for this mount. Omitting `id` from an apply is a low-level/test path that allocates a separate flow without a README receipt.

## Pinned invariants

- Reuse the flow id (`host.id`); each apply is fresh JavaScript.
- Retain live handles directly on top-level `host.ns.*`; nested or unretained handles close at cleanup.
- Every launch needs an explicit `on` profile. `host.run` is one-shot.
- Raw cells start in column 1 and end with `! <EOF>`. Prefer raw `patch`/`write` for source edits; do not base64-wrap source to avoid quoting.
- Await asynchronous operations. Diagnose failures using `code` and `traceback`; bound large output with `.seek(...)`.
- Before using an unfamiliar API, read its topic with `host.doc(topic)`; `host.doc()` lists topics. Capabilities have `host.elevated.doc(name)`.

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

Use `await host.open({on})` and retain the console on `host.ns` when process state must survive calls. Read `host.profiles.doc()` before using consoles, SSH, custom adapters, or HostLink. `windows-pwsh-admin` is console-only and requires raw bang commands; read that profile document for its UAC binding/recovery procedure.

## Read and edit files

Set `host.workspace.set({on,cwd})` before using relative paths; built-in execution profiles inherit it unless given their own cwd. Realm workspaces are pinned and expose only `get()`.

~~~js
host.workspace.set({ on: "windows-pwsh", cwd: "C:/work/project" });
const file = await host.read("README.md");
return file.text.seek("setup", { maxChars: 2000 });
~~~

Prefer raw `write` for a whole file and raw `patch` for a complete V4A patch. Read `host.doc("bang")` for framing and `host.doc("files")` for routing, patch/replace semantics, and byte APIs. Do not overwrite reserved `host.ns.console`, `host.ns.workspace`, or `host.ns.mcp`.

## Results and documentation

Results carry the flow `id`, returned `value`, and any logs, mail, or errors. A failed apply includes `code` and a bounded operation `traceback`. The apply deadline does not itself stop an in-flight console command.

Use `seek(patterns, {maxChars?})` on large strings instead of returning entire files/logs. Use `host.observe.image(...)` / `host.observe.audio(...)` for media; do not return raw buffers or base64.

## Core documentation index

The topic index is listed here so you can choose directly. Read only the topic relevant to the next operation; `host.doc()` also returns this index.

- `host.doc("runtime")` — state, timers, failure traces, and output projection.
- `host.doc("profiles")` / `host.profiles.doc()` — execution profiles, consoles, UAC, SSH, and HostLink.
- `host.doc("bang")` — raw run/console/write/patch grammar and result binding.
- `host.doc("files")` — workspace routing, text/bytes, patches, and source discovery.
- `host.doc("messaging")` — peer mail, history, listeners, and Self provider binding.
- `host.doc("tasks")` — persistent work, claims, reports, threads, and timeout observation.
- `host.doc("observe")` — images/audio and inline versus media-handle transport.
- `host.doc("automation")` — browser, CDP, desktop, and GUI handle semantics.
- `host.doc("frida")` — native sessions, control endpoints, byte results, and probes.
- `host.doc("mcp")` — configured nested MCP clients and their README latch.
- `host.doc("elevated")` — capability loading, authoring, factories, and routines.
- `host.doc("attach")` — operator Node REPL attachment and detach lifecycle.

## Elevated capabilities

Prefer an existing capability from the generated catalog below for domain work. Read `host.elevated.doc(name)`, then `await host.elevated.load(name)`; use its `skill()` when it supplies workflow guidance. `host.elevated.list()` can refresh the catalog during a flow. Detailed contracts and recovery policies belong in the capability's document.

### Available

{{elevated_catalog}}
