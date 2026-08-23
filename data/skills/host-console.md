# Host console

Call this skill once per agent flow, then use `host_apply`. Plugin arguments are `edit`, optional `id`, optional `timeout`. Do not use `GET_FUNCTION_SCHEMA` for this mount.

## Flow id

`id` names this agent's namespace. It is **not** a live console by itself, and `host_apply` does not continue JavaScript across calls.

- First `host_apply`: omit `id`. The result always includes `id` (`{ id, value }`). Image observations are sibling MCP image blocks; JSON `value` only has stubs. On failure the error JSON still includes `id` when a slot was allocated.
- Every later `host_apply` in this same agent flow must pass that same `id`. Another agent that omits `id` gets a different namespace. Do not reuse an id from someone else's result.
- `host.id` inside the edit equals this flow slot.

## `host.run` is one-shot

Name the execution profile first. `on` is required; there is no implicit spawn. A profile locks the platform, transport, shell syntax, quoting, cwd conversion, and process launcher. Do not try to combine those fields yourself.

- `{ on: "windows-bash" }` — the default Windows profile: native Git Bash and Bash syntax. Use `/c/...` or `C:/...` paths in command lines.
- `{ on: "windows-pwsh" }` — native PowerShell 7 and PowerShell syntax. Choose it only for PowerShell-specific commands.
- `{ on: "wsl-ubuntu" }` / `{ on: "wsl-debian" }` — a WSL guest on the **same** PC as the Windows profiles (`C:\` ↔ `/mnt/c`, `\\wsl$\Ubuntu\...`). Not a separate machine.
- Future `{ on: "ssh-lab" }` would be elsewhere; do not assume `C:\` / `wsl$` interop.

`await host.run({ on }, line)` always starts a fresh process and throws it away. `cd` in one `host.run` does not affect the next. Chain with `&&` in a single line, or hang a console.

```javascript
const win = await host.run({ on: "windows-bash" }, "pwd");
const pwsh = await host.run({ on: "windows-pwsh" }, "Write-Output $PWD");
const linux = await host.run({ on: "wsl-ubuntu" }, "pwd");
return { win: win.stdout, pwsh: pwsh.stdout, linux: linux.stdout, catalog: host.environments };
```

Timeout lives on the same object: `host.run({ on: "windows-bash", timeoutMs: 8000 }, line)`. Do not put `line` inside the object. Empty `{}` is rejected. `host.profile` names the Host's default profile; every spawn still requires an explicit `on`. `host.environments` lists available locked profiles.

Parallel one-shots: `Promise.all([host.run({ on: "windows-bash" }, "…"), host.run({ on: "wsl-ubuntu" }, "…")])`.

## Namespace (`host.ns`)

Same `id` gives the same `host.ns` object. It is this agent's persistent runtime surface, not only a bag.

**User-mounted keys** (`host.ns.foo = …` at the **top level**): custody. Handles, functions, and values persist. JS locals (`const` / `n = …`) do **not**. Nested `host.ns.meta.shell = sh` does **not** keep the process. An unhung `host.open({ on })` / `host.cdp.attach` / `host.cdp.newPage` / `host.browser.launch` handle is closed when this apply returns.

**Reserved keys** are provided by the runtime; do not assign over them:

- `host.ns.console` — this flow's default persistent shell (created on first `.run`). Closed by `host.close()` or `.close()`.
- `host.ns.workspace` — alias of `host.workspace` (this flow's tree). Cleared by `host.close()`.
- `host.ns.mcp` — process-wide MCP client registry (operator `host_mcp.json`). Survives `host.close()`.

`await host.close()` drops this id's whole namespace (user keys + workspace + default console + hung consoles + hung CDP **handles** + hung browser sessions). MCP clients stay up. There is no TTL. Forgotten consoles live until `host.close()` or MCP process restart. That leftover is expected.

```javascript
await host.ns.console.run({ on: "windows-bash" }, "cd ~/work");
host.ns.flag = 1;
const sh = await host.open({ on: "windows-bash" });
host.ns.dev = sh;
await sh.run("pwd");
await host.ns.console.run("pwd");
return { output: host.ns.console.output };
```

Later apply with the same `id`:

```javascript
const here = await host.ns.console.run("pwd");
const dev = await host.ns.dev.run("pwd");
return { flag: host.ns.flag, here: here.stdout, dev: dev.stdout, unread: host.ns.console.read() };
```

`host.ns.console.output` is the accumulated log (runs plus idle/background bytes). `host.ns.console.read()` returns `{ text, truncated }` and clears the unread log. Hung `host.open({ on })` handles have the same `output` / `read`. `await host.ns.console.close()` or `await host.ns.dev.close()` drops only that console; other ns keys remain.

## Observe

`host.observe.image(...)` marks runtime bytes as **this apply's** vision observation. It is not a file write, and it does not hang on `host.ns`.

```javascript
const image = await host.observe.image("/tmp/shot.png");
const shot = await page.screenshot(); // Uint8Array
return { structure, image: await host.observe.image(shot) };
```

JSON `value` keeps a stub `{ observe: "image", mimeType, bytes }` (`bytes` is length). The PNG/JPEG/WebP itself is a sibling MCP `{ type: "image" }` block (same envelope as `figma_take_screenshot`: text metadata + image). Do not `return` raw buffers or base64 of the picture.

Accepts a path, `Uint8Array` / `Buffer`, a `data:image/...;base64,...` URL, or `{ data }` (CDP `Page.captureScreenshot` shape). Magic bytes must be PNG, JPEG, or WebP.

## File edit

Do **not** create or edit files through `host.run` / `tee` / `echo` / `base64 -d`. The edit string is already a JSON/JS channel; disk writes go through Node `fs`.

File operations use the same `{ on }` environment profile as `host.run`; there is no default WSL distro. A self-describing absolute path (`C:\\...`, `\\\\wsl$\\Ubuntu\\...`, `/mnt/c/...`) may omit `on`. A bare POSIX path on Windows needs a leading profile. Set an environment-bound workspace before relative paths; relative file operations then inherit it.

```javascript
const src = await host.read({ on: "wsl-ubuntu" }, "/home/psi-cmd/work/app/src/a.ts");

host.workspace.set({ on: "wsl-ubuntu", cwd: "/home/psi-cmd/work/app" });
host.workspace.get();
await host.replace("src/a.ts", "old", "new");     // inherits wsl-ubuntu
await host.replace({ on: "wsl-ubuntu" }, "src/a.ts", "x", "y", { replaceAll: true });
await host.write({ on: "wsl-ubuntu" }, "src/b.ts", body);
await host.patch({ on: "wsl-ubuntu" }, v4aText);
```

`workspace` is reserved (`host.workspace` / `host.ns.workspace`). Do not assign over it.

- Relative file paths, and `host.run` / `host.open` with `{ on }` and no `cwd` after a set: use the workspace. Relative file paths throw if it is not set. Do not guess the gateway cwd.
- Environment routing is explicit and flat: `host.read/write/replace/patch({ on: "wsl-ubuntu" }, ...)` pins that operation to Ubuntu; `wsl-debian` is a separate peer. `distro` is not a public file-routing option. If `on` and a self-describing path disagree (for example `wsl-ubuntu` plus a Debian UNC path), the operation throws.
- Existing `host.ns.console` is not `cd`'d when you `set` workspace. A new default console or `host.open({ on })` without `cwd` starts in the workspace.
- `replace` is exact text. If `old` occurs more than once, throw unless `{ replaceAll: true }`. No fuzzy match. Same-path `replace` / `write` / `patch` are queued (parallel edits to one file do not drop updates).
- `write` overwrites the whole file and keeps the existing POSIX mode. Small edits should use `replace` or `patch`. On Windows, `C:\\` / `/mnt/c` use Node `fs.chmod`. POSIX and `\\\\wsl$\\` content still go over UNC; mode restore and symlink checks run inside the distro (`stat` / `chmod` / `test -L`) so 755 survives replace/write/patch.
- `host.patch` preflights every hunk; a context miss leaves **all** files unchanged. Existing files keep their newline convention (CRLF stays CRLF).
- `read` / `write` / `replace` return `{ path, bytes, replaced? }` (read also has `text`). Full `read` is capped; pass `startLine`/`endLine` (1-based, inclusive) or `offset`/`length` for a slice. `offset`/`length` are UTF-8 byte indexes (same unit as `bytes`); they must land on code-point boundaries or the call throws. Do not round-trip the whole file back as the apply result unless you need it.
- Newlines are stored as given. Do not convert CRLF. Symlinks are rejected (`symlink unsupported`); they are not followed and not replaced. On `\\\\wsl$\\`, that check is Linux `test -L`, not Windows `lstat`.

V4A (`host.patch`) is Codex apply-patch:

```text
*** Begin Patch
*** Add File: hello.txt
+Hello world
*** Delete File: gone.txt
*** Update File: src/a.ts
*** Move to: src/b.ts
@@
-old
+new
*** End Patch
```

Add File lines must start with `+`. Hunk lines start with ` `, `-`, or `+`. Do not invent unified-diff line numbers.

`host.run` is for processes, git, and package managers — not file bodies.

## Extra consoles

`const sh = await host.open({ on: "windows-bash" }); await sh.run("ls");` is edit-local unless you hang it on `host.ns`:

```javascript
host.ns.dev = sh;
```

Unhung `host.open({ on })` handles are closed when this apply returns. Do not mint a new MCP `id` for them.

## CDP (optional)

Talks to Chrome remote debugging (default `http://127.0.0.1:9222`, or pass `httpUrl` / `port`). This is a **persistent WebSocket**, not the one-shot MCP `cdp_call_current` wrapper.

`host.cdp.attach` / `host.cdp.newPage` are like `host.open({ on })`: hang the **handle** on `host.ns` or that WebSocket closes when this apply returns. Closing a handle does **not** close the Chrome tab/target. `newPage` creates a real target that stays until you send `Page.close` / `Target.closeTarget` (or the browser exits). `host.close()` drops hung CDP handles on this id only. There is no default `host.ns.cdp` singleton.

```javascript
const tabs = await host.cdp.list();
host.ns.page = await host.cdp.attach({ url: "example.com" });
const href = await host.ns.page.eval("location.href");
await host.ns.page.send("Page.reload", {});
return { tabs, href: href.result?.value, unread: host.ns.page.readEvents() };
```

`attach` takes `index`, `pageId`, or a URL substring (`url`). `url` must match exactly one target (0 or many throws; pass `pageId` or `index` to disambiguate). Do not pass a bare string. `page.on("Runtime.consoleAPICalled", handler)` persists with the handle. `page.events` / `readEvents()` are a tail of CDP events. This edit has no `setTimeout`; wait by reading events or on the next apply.

## Browser (Camoufox / Playwright)

`host.browser.launch({ engine: "camoufox" })` starts Camoufox (Firefox) via Playwright **persistent profile**, **headless by default**. Pass `headless: false` only when the operator asked for a visible window. Headless is process-wide: a live session for that `userDataDir` is all headed or all headless; a second `launch` with the opposite value throws (close it or use another dir). On Windows the default backend is native `%USERPROFILE%\.cache\camoufox\camoufox.exe` (profile `%USERPROFILE%\.cache\camoufox-profiles\main`). `CAMOUFOX_BACKEND=wsl` uses the WSL Linux binary under `~/.cache/camoufox/browsers/official/…` (profile `~/.cache/camoufox-profiles/main`). Cookies and logins survive `browser.close()` / MCP restart for that profile. In this Host process, a second `launch` of the same `userDataDir` **reuses** the live browser (`mode: "shared"`) instead of starting another; a new process is `mode: "persistent"`. Another OS process using that directory still fails.

Hang **this flow's lease handle** on `host.ns` or only that lease is dropped when this apply returns (the process stays if another flow still holds a lease). `handle.close()` / `host.close()` drop this flow's lease; the last lease closes the browser. Hanging only a `Page` (`host.ns.paper = page`) does **not** keep the lease; hang `host.ns.web` (the handle). Shared sessions see the same tabs. There is no `host.browser.click()` — use native Playwright `Page` / `Locator`.

```javascript
host.ns.web = await host.browser.launch({ engine: "camoufox" });
const page = await host.ns.web.newPage();
await page.goto(url);
return { title: await page.title(), image: await host.observe.image(await page.screenshot()) };
```

Playwright's default timeout is this apply's deadline minus 3s, so locator waits fail before the apply deadline. `page.on` closures belong to this apply's vm; do not rely on them across applies. Use `waitForEvent` only in this apply.

`host.cdp` is the Chrome DevTools escape hatch. Do not `host.cdp.attach` and Playwright-CDP the same Chrome target. Returning a Page from the edit freezes to `{ type: "playwright.Page", url }`; screenshots go through `host.observe.image`.

## Spawn (`on`)

Pass `{ on }` at **create** time. After `host.open({ on })`, `handle.run(line)` stays pinned; do not pass `on` again. First `host.ns.console.run` must be `run({ on }, line)`; later calls are `run(line)`.

```javascript
host.ns.proj = { on: "wsl-ubuntu", cwd: "/home/psi-cmd/work" };
const r = await host.run(host.ns.proj, "pwd");
host.ns.wsl = await host.open(host.ns.proj);
await host.ns.wsl.run("pwd");
```

Optional fields on the same object: `cwd`, `user`, `timeoutMs`, and `maxOutputChars`. Do not pass `profile`, `platform`, `via`, `shell`, `exe`, `runtime`, `cwdStyle`, `kind`, or `distro`; those are locked by `on`. Handles expose readonly `on`, `profile`, `via` (`native` | `wsl`), `shell`, and the real distro string for UNC/debug. Hang the `{ on, cwd, ... }` input object on `host.ns` to reopen after a console is closed. For a stretch of work on one profile, hang that console.

Unknown `on` throws and lists `host.environments`.

## MCP clients (optional)

Operator file `host_mcp.json` (or `HOST_MCP_FILE`) uses Cursor's `mcpServers` shape: `command`/`args`/`env`/`cwd` or `url`/`headers`. Codex `http_headers` / `bearer_token_env_var` are accepted. A server may also set `README_FIRST` to a canonical local skill/manual path.

`host.ns.mcp` is a reserved capability mount, not a user-owned handle: clients are process-wide and shared across flow ids, while a configured `README_FIRST` latch is flow-local. `list()` still exposes the synthetic `README_FIRST` **and the full upstream tool catalog** so the model can see the system shape before onboarding. Any other `call()` is rejected until that flow calls `README_FIRST`. The returned manual content is hashed; if the file changes, that flow is locked again. `host.close()` clears the flow latch but does not close the shared MCP client. An empty object means no servers are configured yet. Names with `/` need brackets.

```javascript
const names = Object.keys(host.ns.mcp);
const mem = host.ns.mcp["agent-memory"];
const tools = await mem.list();                         // README_FIRST + full catalog
const manual = await mem.call("README_FIRST", {});    // mandatory for this flow
const digest = await mem.call("memory_digest", { scopes: ["project:foo"] });
return { names, tools: tools.map((t) => t.name), manual, digest };
```

Do not add servers from the edit. Do not wrap CDP-style session tools here when a native handle exists.

## Using Host as an environment

The examples in this skill demonstrate mechanics; they are **not** prescribed workflows. Direct primitive use is valid during exploration.

One successful trace is not enough reason to create a wrapper. If repeated interaction exposes stable mechanics, this flow may keep them as a local executable abstraction on `host.ns`; keep task-dependent judgment outside it. If the abstraction stops matching the world, return to the primitives and revise or discard it.

If the world continues beyond one `host_apply`, it can continue running and be observed on a later apply rather than being forced to finish inside one call. A `start`/`poll` interface is one possible shape, not a required API.

```javascript
// Early exploration: a coarse observation can be reasonable.
const text = await page.locator("body").innerText();
return { text };

// Later, if repeated use has exposed stable mechanics, this flow might keep:
// host.ns.lab = { start, poll };
// const ticket = await host.ns.lab.start(question);
// ...on a later apply...
// return await host.ns.lab.poll(ticket);
```

Both forms are valid; the second is useful only when the repeated structure is worth keeping.

`host.elevated` is a project-local library of Node factories (`create : Host → Capability`), not a serialization of a live `host.ns` closure and not the apply sandbox. Apply stays `{ host, console }` (no `fetch` / `fs` / `setTimeout`). `load` compiles `create.mjs` as a Host-process ESM module: `fetch`, `import` of `npm -g` packages, and `process.env` (including `secrets.env`) are available there. Bare imports resolve against Host `node.exe`'s `npm root -g` — install `sharp`, `mediabunny`, and `@mediabunny/server` on that Node, not WSL. `host` is still this apply's object (`attach` / `launch` / `load` stay apply-gated). **Prefer a matching line below over `host.browser.launch` / `host.cdp` / scraping.** `load` in this apply and hang the return on `host.ns`. `host.close()` does not remove library entries or cache data. Tracked capability source lives under `host-elevated/<name>/`; runtime/derived data lives under ignored `.cache/host-elevated/<name>/`. `load` injects `{ host, secrets, cacheDir }`; source-relative files are normal module/file relationships and need no `sourceDir` contract. For an existing capability, edit that directory directly and call `load(name)` again to test the current working tree.

### Available

{{elevated_catalog}}

`list()` returns `{ name, summary, usageLine }`. `doc(name)` is the semantic interface (those fields plus `doc`; no source). `source(name)` is the maintainer interface: factory text you can pass back to `register`. Do not call `source` while browsing `list`, and do not `return` the source from an apply unless this apply is revising it.

After the user asked for a new library entry: write a factory, then `await register`; registration writes the tracked `host-elevated/<name>` definition. Match an existing capability's field roles — `list()` plus `doc(name)` on **one** peer. Copy the contract, not the implementation. Do not `return` that peer's `doc` or `source`. `usageLine` values are already in **Available** above. A debug factory may use only `host`; a fuller factory may `fetch` / `import` global packages. Both `load` in the same Node factory runtime.

- `summary` — when to reach for it (no call, no substrate)
- `usageLine` — the one happy-path call; anything else says `doc()`
- `doc` — full methods, returns, apply/lifetime boundaries
- `source` — `async ({ host, secrets, cacheDir }, opts) => …` only

```javascript
// After the user asked for a library entry: rewrite as a factory, then register.
await host.elevated.register({
  name: "lab",
  summary: "search a site this operator already uses",
  usageLine: "load then search(question) → {hits}; ranking stays with you.",
  doc: "Guarantees: { search(question) }. Does not keep a live page across host.close().",
  source: `async ({ host }) => ({
    search: async (question) => ({ question }),
  })`,
});

// A later flow (possibly a new id): load is how you use it.
host.ns.lab = await host.elevated.load("lab");
return await host.ns.lab.search("b");
```

## Raw bang cells

Use a first-column bang cell when a command, file body, or V4A patch would otherwise require JavaScript string escaping. The body is captured before JavaScript parsing and passed directly to the existing Host API:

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
```

Full headers always name a locked profile: `windows-bash`, `windows-pwsh`, or `wsl-<distro>`. Operations are exactly `run`, `console`, `write`, and `patch`; there is no `shell` alias. A run result or console handle target is either a plain identifier or `host.ns.<identifier>`. Plain identifiers last only for this apply. A `host.ns.*` console can be reused by later applies with the same flow id.

`console` creates the target with `host.open({ on })` only when it does not exist. An existing target must be a Host console on the same profile. The short `! <target>` form only reuses an existing console. `write` treats the rest of its header as the path, including spaces. `patch` accepts no header path: its body is one complete V4A patch, and relative paths use `host.workspace`.

Both the header and the exact `! <EOF>` marker must begin in column 1. Payload text between them retains LF/CRLF, the final newline, quotes, backslashes, template syntax, and shell metacharacters. The literal line `! <EOF>` cannot occur inside a raw payload; use ordinary JavaScript for that rare case. Because bang scanning happens before JavaScript lexing, a column-1 bang marker inside a comment or template is still protocol syntax.

## Each apply is new JS

Helpers and assignments from a previous apply are gone unless you stored them on `host.ns`. Put continuation in the namespace, files, pid files, or the JSON you `return`. The sandbox is `{ host, console }` (no `setTimeout` / `fs`).

## edit quoting

The edit is host-console statements (`host` is in scope). Use raw bang cells for multiline run/console commands, file bodies, and complete V4A patches. Ordinary `host.write` / `host.replace` / `host.patch` calls remain available when JavaScript values are more convenient.

`host.run` / `host.ns.console.run` feed a line to a profile whose grammar is fixed by `on`. For ordinary JavaScript calls, nested quotes can still break in the outer edit; use a bang cell when the payload should bypass JavaScript string escaping.

Do not base64 a command or file body merely to avoid quoting. Use a raw cell or the file APIs. Return a JSON-serializable value from the edit. Pictures go through `host.observe.image`, not that JSON value.

## Deadline vs stopping a process

`timeout` on `host_apply` is a deadline for this apply only. It does **not** send a stop signal and does **not** cancel an in-flight run line.

One-shot `host.run` dies with the process. `host.ns.console` stays up after a deadline; the next `run` on it may still be busy. Do not treat connector timeout as Unix cancellation.

If a line must not outlive N seconds, wrap **that line** with the host's own deadline tool (for example GNU `timeout`).

If a job should outlive this apply: start it on `host.ns.console` (or a hung `host.open({ on })` handle) in the background, return, then later `host_apply` with the **same** `id` and poll that console (run or `output` / `read`).

## One console, one queue

On `host.ns.console` (and on a `host.open({ on })` handle), `run` is one-at-a-time. Wall time for several awaits is roughly the sum.

Do not concurrently mutate the same working tree from two consoles.

## `exit` vs a child status

A lone `exit` on `host.ns.console` ends that console. The next `host.ns.console.run({ on }, line)` with the same `id` opens a fresh console (namespace bag still there).

To return a status without killing the console, run that line in a child (`bash -c "exit 7"`, `cmd /c exit 7`, …).

## Output tails

Each stream may keep only a tail (`stdoutTruncated` / `stderrTruncated` / `outputTruncated`). Raise the local max if you need more per line; this is not an API total-size cap.
