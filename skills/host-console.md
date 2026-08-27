# Host console

`README_FIRST()` allocates the Host flow id shown above and returns this full manual. On later turns call `README_FIRST({ id })` with that same id: when this effective manual is unchanged it returns only the pinned invariants below; after the manual or injected elevated catalog changes, each id receives the full manual once before returning to the compact form.

Normally pass that id to `host_apply`. `host_apply` still permits omitting `id` as a low-level/test allocation path, but doing so creates a separate flow and does not count as having read the current README. `host_apply` arguments are `edit`, optional `id`, and optional `timeout`; do not call `GET_FUNCTION_SCHEMA` for this mount. The edit is JavaScript with `host` and `console` in scope, plus the raw bang-cell syntax below.

## Pinned invariants

- Reuse the exact flow id returned by `README_FIRST` (or by a deliberately id-less `host_apply`) for later calls in that trajectory; `host.ns` is flow-local state.
- Each `host_apply` is fresh JavaScript. Persist only deliberate flow state through `host.ns`, files, or external process state.
- `host.run` is one-shot and every process launch names an explicit execution profile. Built-ins are `windows-bash`, `windows-pwsh`, and `wsl-<distro>`; a flow may register additional profiles with `host.profiles.register(...)`.
- Flow-local profiles survive later `host_apply` calls that reuse this flow id and disappear with `host.close()` / runtime teardown.
- `host.message(targetId, text)` queues free-form peer context to any valid flow id; your current or next `host_apply` may return it as optional top-level `message`.
- Consult the full manual only when detailed file, bang-cell, console, browser/CDP/Frida, media, MCP, or elevated-capability semantics are needed.

## Flow id

The normal flow id comes from `README_FIRST()`. Every `host_apply` success returns `{ id, value }`; failures also carry `id` once allocated. Reuse that exact id for every later apply in this agent flow so its `host.ns` and workspace remain isolated from other agents. Omitting `id` on `host_apply` still allocates a new flow for low-level/test use. `id` names a namespace/trajectory address, not a console.

Another agent that knows a flow id may push free-form context into that flow with `host.message(targetId, text)`, even when that flow has no current namespace in this Host process. The target's current apply, if still running, or otherwise its next `host_apply` returns the text as an optional top-level `message` alongside `id` and `value`. Messages are delivered once. If several arrive before delivery, they are preserved in arrival order and joined with a blank line. The message body has no required schema; when useful, begin by saying in ordinary language what work you followed the target through so it can judge whether the comment is stale.

```javascript
return host.message("h1234abcd", "I followed your work through the failed name→id hook experiment. That negative result does not test whether the lookup exists; the trigger may never exercise it.");
```

## Profiles and one-shot run

A profile is an execution adapter: it owns how a command reaches and is interpreted by its execution endpoint. Host does not assign transports such as SSH, proxies, serial links, containers, or REPLs their own routing types.

Host starts with these locked profiles:

- `windows-bash` — native Git Bash; prefer this for ordinary Windows work.
- `windows-pwsh` — native PowerShell 7.
- `wsl-<distro>` such as `wsl-ubuntu` — that WSL guest on the same PC.

The built-in profile fixes shell syntax, quoting, cwd conversion, and launcher. Do not pass `kind`, `distro`, `shell`, `via`, or other overrides. `host.profiles.list()` lists built-ins plus profiles registered on this flow; `host.environments` is the compatibility listing.

Register a temporary adapter with `host.profiles.register(name, adapter)`. `oneShot(command, context)` may return `[exe, ...args]` or `{ exe, args?, env?, cwd?, stdin? }`. A console adapter supplies `spawn()`, `frame(command, marker)`, optional `init(cwd)`, and optional `end(marker)`; `end` must match the completion record with numeric status in capture group 1. `host.profiles.protocols` contains reusable `bash`, `pwsh`, `node`, and `python` framing. The Node/Python protocols make an ordinary interactive REPL usable as a Host console without classifying it as a shell or transport.

Common SSH profiles need almost no adapter code. A string is passed straight to `ssh` as its target, so it may be a hostname or an alias from `~/.ssh/config`:

```javascript
host.profiles.register("lab", host.profiles.helpers.ssh.bash("lab-from-ssh-config"));

const r = await host.run({ on: "lab" }, "uname -a");
```

Or specify connection parameters directly. `port`, `identityFile`, `proxyJump`, `configFile`, and arbitrary pre-target `sshArgs` are optional. `sshExe`, `bashExe`, and `pwshExe` may override executable names when required:

```javascript
host.profiles.register("win-lab", host.profiles.helpers.ssh.pwsh({
  host: "10.0.0.8",
  user: "alice",
  port: 2222,
  proxyJump: "gateway",
}));
```

The SSH helpers still return ordinary adapters; they do not introduce an SSH profile kind. For less common cases, construct an adapter directly. `docker exec`, `kubectl exec`, serial bridge programs, and application REPLs are likewise just different argv/process recipes and, when needed, different framing.

For a local or wrapped REPL, spread the framing protocol and supply only its launcher:

```javascript
host.profiles.register("py", {
  console: {
    ...host.profiles.protocols.python,
    spawn() { return ["python", "-i", "-q"]; },
  },
});
```

```javascript
const r = await host.run({ on: "windows-bash", cwd: "C:/work", timeoutMs: 8000 }, "pwd");
return { stdout: r.stdout, stderr: r.stderr, status: r.status, on: r.on };
```

`host.run({ on, cwd?, timeoutMs?, maxOutputChars? }, line)` starts a fresh process every time. Its `cd` does not affect the next call; chain dependent commands in one payload, use a workspace, or keep a console. Parallel independent runs may use `Promise.all`.

## Large strings

Every string in an apply has `seek(patterns, { maxChars? })`. Use it when a complete file, command output, log, HTML, or JSON string is too large to return. It finds literal strings or regular expressions and returns a plain string containing bounded, merged context with original UTF-16 offsets and line numbers:

```javascript
const result = await host.run({ on: "windows-bash" }, "some-command");
return result.stdout.seek(["fatal", /error|failed/gi], { maxChars: 12_000 });
```

`patterns` is one non-empty string or RegExp, or a non-empty mixed array. `maxChars` defaults to 12,000 and may be 256–100,000; it includes context markers. Each matching query keeps its first complete match, first matches receive readable line context before later occurrences, and nearby windows merge. Partial misses are listed. If the first complete match for every matching query cannot fit, narrow the queries or raise `maxChars`. Do not add `before`, `after`, offsets, or line-window options; use ordinary `indexOf` / `exec` / `slice` when you already know a location.

## Raw bang cells

Use first-column bang cells for commands, file bodies, or V4A patches that should not pass through JavaScript string escaping. They may be interleaved with ordinary JavaScript.

```text
! windows-bash run result
printf '%s\n' "$(pwd)" '${literal}' `date`
! <EOF>

! windows-pwsh console host.ns.dev
Set-Location 'C:\Program Files'
Get-Location
! <EOF>

! host.ns.dev
Get-ChildItem
! <EOF>

host.workspace.set({ on: "windows-bash", cwd: "C:/work/project" });

! windows-bash write path with spaces/script.sh
#!/usr/bin/env bash
echo "$HOME"
! <EOF>

! windows-bash patch
*** Begin Patch
*** Update File: src/example.js
@@
-old
+new
*** End Patch
! <EOF>

return { status: result.status, output: host.ns.dev.output };
```

The full forms are:

```text
! <profile> run <target>
! <profile> console <target>
! <profile> write <path including spaces>
! <profile> patch
```

- Profile names are explicit and may refer to a built-in or a profile registered on this flow. Operations are exactly `run`, `console`, `write`, and `patch`; there is no `shell` alias. Bang parsing does not hard-code the profile catalog; capability checks happen when the operation dispatches.
- A target is a plain identifier or `host.ns.<identifier>`. `run` assigns its result. A plain console target lasts only this apply; `host.ns.*` can survive later applies with the same id.
- A full `console` header creates a missing target with `host.open({ on })`, then runs the payload. An existing target must be a Host console on the same profile. `! <target>` only reuses an existing console.
- `write` treats the remainder of its header as the path and discards the result. `patch` takes no header path; its body is one complete V4A patch. Relative paths use the flow workspace.
- The header and exact `! <EOF>` line must start in column 1. Payload text preserves LF/CRLF, its final newline, quotes, backslashes, template syntax, and shell metacharacters. The literal line `! <EOF>` cannot appear inside a raw payload; use ordinary JavaScript for that rare case.
- Bang scanning happens before JavaScript lexing. A column-1 marker inside a comment or template is still protocol syntax. A line such as `!flag` is ordinary JavaScript.

## File and workspace

Use file APIs instead of shell redirection or base64:

```javascript
host.workspace.set({ on: "windows-bash", cwd: "C:/work/project" });
const src = await host.read("src/a.ts");
await host.replace("src/a.ts", "old", "new");
await host.replace("src/a.ts", "x", "y", { replaceAll: true });
await host.write("src/b.ts", body);
await host.patch(v4aText);
return { workspace: host.workspace.get(), text: src.text };
```

Relative paths require `host.workspace.set({ on, cwd })` and inherit that environment. Built-in execution profiles also inherit that file workspace's cwd unless they pass their own. Flow-local execution adapters do not translate or inherit a workspace from another execution world; pass their `cwd` explicitly and the adapter receives it in `context.cwd`. Absolute file paths may instead use a leading `{ on }` when routing is ambiguous: `host.read({ on: "wsl-ubuntu" }, "/home/me/app/a.ts")`.

The current flow-local adapter API provides execution capabilities (`run` and/or `console`). It does not pretend an arbitrary endpoint shares the Host machine's filesystem: `read`/`write`/`replace`/`patch`/file-backed `workspace` against such a profile fail with `profile "..." does not provide files`. A future files adapter can add that capability without introducing path translation between unrelated execution worlds.

`replace` is exact and requires one match unless `{ replaceAll: true }`. `write` replaces the whole file. `patch` is Codex V4A, preflights all hunks, and leaves every file unchanged if any hunk fails. Newlines are stored as supplied; existing files retain their convention when patched.

Reads return `{ path, text, bytes }`; writes and patches return compact metadata. For a large read, use `startLine`/`endLine` or UTF-8 `offset`/`length` rather than returning the whole file.

## Namespace (`host.ns`)

Each apply is new JS: local variables and helpers disappear. Put state that must survive on a top-level user key such as `host.ns.dev`; nesting a live handle inside another object does not retain it. An unhung `host.open`, CDP, browser, or Frida handle is closed when the apply ends.

Reserved runtime keys must not be overwritten:

- `host.ns.console` — this flow's default persistent console.
- `host.ns.workspace` — alias of `host.workspace`.
- `host.ns.mcp` — configured process-wide MCP clients.

```javascript
await host.ns.console.run({ on: "windows-bash" }, "cd C:/work && pwd"); // first run selects profile
const here = await host.ns.console.run("pwd");                         // later runs stay pinned
host.ns.dev = await host.open({ on: "windows-bash", cwd: "C:/work" });
await host.ns.dev.run("pnpm dev");
return { here: here.stdout, output: host.ns.dev.output };
```

Console handles expose readonly profile metadata, accumulated `output`, and `read()` which returns `{ text, truncated }` and clears unread output. Runs on one console are queued. `close()` drops that console; `await host.close()` drops this id's user namespace, workspace, and retained handles.

## Observe

Use `host.observe.image(input)` for PNG/JPEG/WebP bytes, a path, data URL, or screenshot result. It returns a small JSON stub while the actual image is emitted as a sibling MCP image block. Do not return raw image buffers or base64.

```javascript
const shot = await page.screenshot();
return { image: await host.observe.image(shot) };
```

Use `host.observe.audio(input)` the same way for WAV/MP3/FLAC/Ogg bytes, a path, or an audio data URL. It returns a small JSON stub while the actual audio is emitted as a sibling MCP audio block.

```javascript
return { audio: await host.observe.audio("C:/renders/preview.wav") };
```

## Optional capabilities

- `host.cdp.list/attach/newPage` provides native Chrome DevTools handles. Hang the handle on `host.ns`; closing it does not close the browser tab. Use `Page.close` or `Target.closeTarget` to destroy a target.
- `host.browser.launch({ engine: "camoufox", headless? })` returns native Playwright objects. It is headless unless the operator asks for a visible window. Retain the root browser handle on `host.ns`, not only a `Page`.
- `host.desktop` is the browser-like Windows computer-use surface: `process(...).window(...)` returns a lazy window object and `click/type/key/scroll/screenshot/dispatch` may use Umbriel's semantic, posted-message, visual, and physical fallbacks to complete the requested desktop action.
- `host.gui` is the CDP-like Windows GUI mechanism surface. Window objects are lazy identity descriptions, not cached HWNDs: `host.gui.process("reaper.exe").window({ title: /^FX:/ }).window({ className: /^Plugin/ })` re-evaluates the native window relation on every operation. Final 0-match targets fail absent; final multi-match targets fail `ambiguous_target` and must be refined. Use `uia.inspect`/`ui(selector)` for explicit UIA patterns, `post.*` for targeted posted messages, `physical.*` for real input, `capture({via:"printWindow"|"wgc"})` for an explicit capture mechanism, and `raw.postMessage` for native protocol escape hatches. `host.gui` never silently upgrades one transport to another; a delivered posted message is not reported as a verified semantic success.
- `host.frida.list()` lists local processes and `host.frida.attach(pidOrExactName)` returns a native Frida session handle. Retain the session (or a derived module/script handle) on a top-level `host.ns` key to keep it attached across applies. `session.eval(source)` runs one injected probe and returns `{ value, messages }`; `session.script(source)` loads a persistent script whose `read()` drains Frida messages and whose `exports` exposes Frida RPC exports. `session.module(name)` gives the same eval/script surface with `module = Process.getModuleByName(name)` prebound. Injected code remains ordinary Frida JavaScript (`Interceptor`, `NativeFunction`, `Memory`, etc.).
- `host.ns.mcp["server-name"].list()` shows a configured nested MCP catalog. If that server exposes `README_FIRST`, call it before its other tools; then use `.call(name, args)`.
- `host.elevated` loads project-local capabilities. Prefer a matching catalog entry over rebuilding stable mechanics with browser/CDP primitives. `list()` gives summaries, `doc(name)` gives the contract, and `load(name)` returns the capability to retain on `host.ns`. Inspect `source(name)` or use `register(...)` only when the user explicitly asks to revise or create a capability.

When the user explicitly asks for a new capability: Match an existing capability's field roles using `list()` and `doc(name)` on one peer; copy its contract shape, not its implementation.

Register it with `await host.elevated.register({ name, summary, usageLine, doc, source })`. Its source is a Host-process ESM module; bare imports resolve from the Host Node installation's `npm root -g`.

### Available

{{elevated_catalog}}

## Each apply is new JS

The sandbox is `{ host, console }`; there is no direct `fs`, `fetch`, or `setTimeout`. Persist through `host.ns`, files, process state, or the returned JSON. Return JSON-serializable values; use `host.observe.image` for pictures and `host.observe.audio` for audio.

`timeout` on `host_apply` is the deadline for this apply, not cancellation of an in-flight console command. A persistent console may still be busy after the deadline. Put an OS-level timeout inside the command when the child itself must stop, or start background work on a retained console and poll it in a later apply with the same id.

One-shot `host.run` ends with its process. A lone `exit` closes a persistent console; run `bash -c "exit 7"` or an equivalent child when you only need a status. Output may be a tail; check `stdoutTruncated`, `stderrTruncated`, or `outputTruncated` and raise `maxOutputChars` when needed.
