# ChatGPT Tools App

MCP/ChatGPT app server for utility tools. The first tool family retrieves YouTube subtitles via DownSub and Bilibili subtitles via Bilibili's subtitle APIs.

The server uses the MCP SDK plus the Apps SDK tool helper from `@modelcontextprotocol/ext-apps/server`:

- Tools are registered with `registerAppTool`.
- Tool descriptors include `_meta.securitySchemes` for action-level OAuth scopes.
- Tool descriptors deliberately omit `_meta.ui.resourceUri`, so ChatGPT does not create an iframe for tool results.

## Module Layout

- `server.mjs` - Express, OAuth routes, CORS, MCP HTTP transport, startup and shutdown.
- `tools-server.mjs` - MCP server assembly, shared tool scope checks, app resource registration.
- `subtitle-tools.mjs` - YouTube and Bilibili subtitle tool descriptors and handlers.
- `wsl-tools.mjs` - WSL shell and PTY session management plus WSL tool descriptors and handlers.
- `page-bridge.mjs` - localhost-only HTTP bridge for browser page scripts to write into existing WSL shell/PTY sessions.
- `oauth-provider.mjs` - local OAuth provider, passcode gate, persistent client/token store.
- `config.mjs` - environment-backed constants, scopes, tool metadata helpers.
- `local_mcp.json` / `local-mcp-config.mjs` - declare and validate loopback MCP mounts by OAuth scope.
- `mcp-gateway.mjs` - southbound MCP client, tool proxying, and ChatGPT-facing schema rewrite.
- `host/` - host-console MCP (`host/mcp.mjs` stdio entry): JS `host` global, one-shot `host.run`, file APIs (`host.read` / `replace` / `write` / `patch`) using the same leading `{ on }` environment profile as spawn operations (no default WSL distro), with a flow-slot environment-bound `host.workspace`, persistent state on `host.ns` (independent of `wsl-tools` / page-bridge). Optional `host_mcp.json` (`mcpServers`, Cursor/Codex spawn subset) mounts MCP clients on `host.ns.mcp`. Optional `host.browser.launch({ engine: "camoufox" })` exposes native Playwright `Page`/`Locator` under a root session hung on `host.ns` (headless by default; `headless: false` is the whole process; Windows Host uses native `camoufox.exe` by default (`CAMOUFOX_BACKEND=wsl` for the WSL Linux binary); persistent profile `%USERPROFILE%\\.cache\\camoufox-profiles\\main` on the Windows backend, `~/.cache/camoufox-profiles/main` on WSL; same Host process reuses that dir). Optional `host.elevated` is a project-local Node factory library (`list` / `doc` / `source` / `register` / `load`; `register` stores `usageLine`; README_FIRST injects the catalog; tracked definitions live under `host-elevated/<name>/`; `load` imports `create.mjs` in the Host Node process, injects fresh secrets plus an ignored per-capability `cacheDir` under `.cache/host-elevated/<name>/`, and does not run in the apply sandbox; `npm -g` packages such as `sharp` / `mediabunny` resolve for factory `import`). Optional native `host.cdp.attach` holds a persistent Chrome DevTools WebSocket. `host.observe.image` emits sibling MCP image content. Mounted as scope `host`. Each `host_apply` is appended as JSONL at `%USERPROFILE%\\.cache\\host-apply\\history.jsonl` (`HOST_APPLY_LOG_ENABLED=false` to disable, `HOST_APPLY_LOG_FILE` to move). Files: `mcp.mjs`, `apply-log.mjs`, `runtime.mjs`, `fs.mjs`, `v4a.mjs`, `observe.mjs`, `cdp.mjs`, `browser.mjs`, `elevated.mjs`, `ns-mcp.mjs`.
- `host-elevated/` - tracked Host sub-capabilities. Each capability owns its factory definition, implementation/tests, docs, and source resources; runtime and derived data belong under ignored `.cache/host-elevated/`.
- `cdp-repl.mjs` - standalone Chrome DevTools Protocol REPL prototype, installed in WSL as `~/agent/bin/cdp-repl.mjs`.
- `cdp-windows-proxy.mjs` - Windows-side TCP relay source, installed in WSL as `~/agent/bin/cdp-windows-proxy.mjs`.
- `scholar-labs-flow.mjs` - Google Scholar Labs CDP workflow and session state.
- `scholar-tools.mjs` - Google Scholar Labs MCP tool descriptors and handlers.
- `article-pdf-tools.mjs` - Zotero translator-backed article PDF job tool descriptors and handlers.
- `article-content-tools.mjs` - Zotero translator-routed structured full-text extraction and paged content tool handlers.

## Tools

- `list_youtube_subtitle_tracks` - lists source and auto-translate subtitle tracks for a YouTube URL.
- `get_youtube_subtitles` - downloads subtitles. If no language is supplied, it defaults to the video's source subtitle track.
  - Default MCP output is `format: "text"`: subtitle cue text concatenated without SRT timestamps.
  - `startTime` and `endTime` select a subtitle time range. Values can be seconds, `MM:SS`, `HH:MM:SS`, or SRT timestamps.
  - `format: "srt"` returns SRT text. `includeTimestamps: true` also returns structured timestamped segments.
- `list_bilibili_subtitle_tracks` - lists subtitle tracks for a Bilibili URL/BVID, or `aid` plus optional `cid`/`page`.
- `get_bilibili_subtitles` - downloads Bilibili subtitles. If no language is supplied, it prefers Chinese, then English, then the first available track.
  - Default MCP output is `format: "text"`: subtitle cue text concatenated without SRT timestamps.
  - `startTime` and `endTime` select a subtitle time range. Values can be seconds, `MM:SS`, `HH:MM:SS`, or SRT timestamps.
  - `format: "srt"` returns SRT text. `includeTimestamps: true` also returns structured timestamped segments.
- `start_wsl_shell` - starts a persistent bash shell in WSL `debian` as user `psi-cmd` and returns a short `id`, normally `101`-`110`.
- `run_wsl_shell_command` - runs a bash command in an existing WSL shell. Shell state such as `cwd`, exported variables, aliases, and functions is preserved for the same `id`.
- `read_wsl_shell_output` - reads shell output buffered by the local page bridge for a shell `id`.
- `list_wsl_shells` - lists WSL shell sessions known by the current server process.
- `close_wsl_shell` - closes a WSL shell session.
- `start_wsl_pty` - starts a persistent WSL pseudo-terminal and returns a short `id`, normally `201`-`210`. Defaults to `bash -l`, or can start a REPL/program such as `python3 -q`.
- `write_wsl_pty` - writes raw terminal input to a PTY and can wait for idle output in the same call.
- `read_wsl_pty` - reads buffered PTY output for a PTY `id`.
- `resize_wsl_pty` - resizes a PTY.
- `interrupt_wsl_pty` - sends Ctrl-C to a PTY.
- `list_wsl_ptys` - lists WSL PTY sessions known by the current server process.
- `close_wsl_pty` - closes a WSL PTY session.
- `read` - read file of provided ID. This is exposed under the separate `read` scope only. The ID may be an active shell or PTY id; if there is no such running shell or PTY, it returns `No Such File`. For one-shot page-bridge ids `100` and `200`, pass the matching `requestId`.
- `scholar_start_session` - starts a Google Scholar Labs search in the selected Chrome CDP target, binds it to a caller-owned `id`, and returns the first result batch.
- `scholar_next_results` - loads the next Scholar Labs result batch for an existing `id`.
- `scholar_ask_followup` - asks a follow-up query inside an existing Scholar Labs session and returns a fresh result batch.
- `article_pdf_start` - starts a browser-backed article PDF download by DOI or publisher URL and returns a job snapshot.
- `article_pdf_wait` - waits up to 55 seconds for an article PDF job to change or finish.
- `article_pdf_cancel` - cancels an article PDF job by id.
- `article_content_start` - starts structured full-text extraction by DOI or publisher URL and returns a job snapshot.
- `article_content_wait` - waits up to 55 seconds for an article content job to change or finish.
- `article_content_get` - returns up to 50,000 characters from a completed article, optionally by section and continuation cursor.
- `article_content_cancel` - idempotently cancels an article content job by id.

The article PDF tools use one `zotero-pdf-downloader` runtime for the lifetime of this process. Call `article_pdf_start` with exactly one `doi` or `url`, then pass its `job.jobId` to `article_pdf_wait` until `job.state` is terminal. A `waiting_for_user` state means the caller should allow the user to finish login or CAPTCHA in the opened Chrome tab and then call `article_pdf_wait` again. The shared runtime is closed on `SIGINT` or `SIGTERM`.

The article content tools reuse that same runtime and Chrome session. Call `article_content_start`, poll with `article_content_wait`, and use `article_content_get` after completion. `article_content_get` supports `sectionId`, an opaque continuation `cursor`, and a bounded `maxChars`; repeat it with the returned cursor rather than requesting an entire long paper in one MCP response. Figure captions and references may be represented in the structured result, but the content path does not return image binaries. Existing `article_pdf_*` behavior is unchanged.

WSL shell and PTY sessions are persistent across MCP calls while this Node server is running. They are not restored after a server restart; OAuth clients and access tokens are persisted separately. Use `run_wsl_shell_command` for marker-delimited bash commands with exit codes. Use the PTY tools for interactive programs and REPLs where the model judges the output boundary from terminal bytes.

## Local Page Bridge

The server also starts a localhost-only HTTP bridge for browser page scripts such as Tampermonkey integrations:

```text
http://127.0.0.1:8788
```

This bridge is not the public MCP endpoint. It shares the same in-memory WSL shell and PTY session maps as MCP, so an `id` created by ChatGPT tools can be written to by a page script. It also accepts special one-shot ids: `100` for a temporary shell command and `200` for a temporary PTY run.

The bridge is intended to bind only to loopback, so it does not require a token. Keep `MCP_PAGE_BRIDGE_HOST` at `127.0.0.1` unless you intentionally want to expose local shell access to another network namespace.

Bridge requests, one-shot execution results, and `read` lookups are logged as JSONL at `data/page-bridge.log.jsonl` by default. Command/input/output fields are stored as fixed-length previews. Set `MCP_PAGE_BRIDGE_LOG_ENABLED=false` to disable, `MCP_PAGE_BRIDGE_LOG_FILE` to move the file, or `MCP_PAGE_BRIDGE_LOG_PREVIEW_CHARS` to change the per-field preview length.

Useful environment variables:

```powershell
$env:MCP_PAGE_BRIDGE_ENABLED = "true"
$env:MCP_PAGE_BRIDGE_HOST = "127.0.0.1"
$env:MCP_PAGE_BRIDGE_PORT = "8788"
$env:MCP_PAGE_BRIDGE_ALLOWED_ORIGINS = "https://chatgpt.com,https://chat.openai.com"
$env:MCP_PAGE_BRIDGE_JSON_LIMIT = "5mb"
```

Interface contract:

```http
GET /v1/sessions
```

Returns current MCP-created sessions:

```json
{
  "ok": true,
  "shells": [],
  "ptys": []
}
```

```http
POST /v1/send
Content-Type: application/json

{
  "id": "101",
  "text": "echo hello",
  "requestId": "optional-userscript-id",
  "source": "optional-label",
  "timeoutMs": 30000,
  "maxOutputChars": 20000
}
```

This is fire-and-forget from the page's perspective. It returns `202` accepted metadata only. The command is queued into the persistent shell, and the completed stdout/stderr/exit metadata is appended to that shell's bridge buffer. ChatGPT reads it with the MCP tool `read_wsl_shell_output`, or with the unified `read` tool if the `read` scope is exposed.

For a one-shot shell, use `id: "100"` and supply a caller-chosen `requestId`. The bridge creates a temporary WSL shell, runs the command once, closes it, and stores the result under that request id:

```json
{
  "id": "100",
  "requestId": "agent-random-id",
  "text": "pwd && git status --short"
}
```

Read the result with:

```json
{ "id": "100", "requestId": "agent-random-id" }
```

The buffered shell output is wrapped like this:

```text
__PAGE_BRIDGE_SHELL_RUN_BEGIN <requestId>
source: <source>
id: <id>
command:
<command>
exitCode: 0
timedOut: false
closed: false
durationMs: 12
stdout:
...
stderr:
...
__PAGE_BRIDGE_SHELL_RUN_END <requestId>
```

```http
POST /v1/send
Content-Type: application/json

{
  "id": "201",
  "text": "print('hello')\n",
  "source": "optional-label"
}
```

This writes raw bytes to the PTY and returns `202` accepted metadata only. PTY output remains in the normal PTY buffer, read by ChatGPT with `read_wsl_pty`, or with the unified `read` tool if the `read` scope is exposed.

For a one-shot PTY, use `id: "200"`, supply a caller-chosen `requestId`, and set `program` to the WSL program name. The Tampermonkey `// EXEC:` header uses the last space-separated token as this program name:

```json
{
  "id": "200",
  "requestId": "agent-random-id",
  "program": "python3",
  "text": "print(1 + 2)\n"
}
```

Read the result with:

```json
{ "id": "200", "requestId": "agent-random-id" }
```

The bridge decides whether a persistent target is a shell or PTY by matching `id` against the current session maps. If the `id` does not exist but is inside the configured shell range (`101`-`110` by default) or PTY range (`201`-`210` by default), the bridge creates that session on demand and then applies the same request. It also accepts `uuid` instead of `id`. For shell input, either `command` or `text` is accepted. For PTY input, either `input` or `text` is accepted.

## OAuth Scopes

The server advertises seven OAuth scopes:

- `subtitle` - required by YouTube and Bilibili subtitle tools.
- `wsl.shell` - required by WSL shell/PTY session discovery, creation, reading, close, resize, and interrupt tools.
- `wsl.shell.control` - required only by the two WSL write tools: `run_wsl_shell_command` and `write_wsl_pty`.
- `read` - required only by the unified `read` tool, which reads output by shell or PTY `id`.
- `google_scholar_lab` - required by Google Scholar Labs CDP tools: `scholar_start_session`, `scholar_next_results`, and `scholar_ask_followup`.
- `article_pdf` - required by browser-backed article PDF job tools: `article_pdf_start`, `article_pdf_wait`, and `article_pdf_cancel`.
- `article_content` - required by structured article tools: `article_content_start`, `article_content_wait`, `article_content_get`, and `article_content_cancel`.

Existing tokens with the older `youtube.subtitles` scope are still accepted for subtitle tools, but new ChatGPT discovery shows the provider-neutral `subtitle` scope.

`tools/list` only requires a valid bearer token, but tool exposure is controlled by the MCP endpoint query string. If no `scope` query is supplied, no tools are exposed. Pass one or more scopes with repeated or comma-separated `scope` values:

```text
/mcp?scope=read
/mcp?scope=wsl.shell,wsl.shell.control
/mcp?scope=subtitle&scope=read
/mcp?scope=google_scholar_lab
/mcp?scope=article_pdf
/mcp?scope=article_content
```

This exposure filter only controls what appears in `tools/list`. Each tool is still tagged with its own `_meta.securitySchemes`, and actual `tools/call` requests are checked against the corresponding OAuth scope.

OAuth discovery is also scoped. The authorization server metadata does not advertise all internal scopes by default; `/.well-known/oauth-authorization-server?scope=read` advertises only `read`, while the same endpoint without `scope` advertises no scopes. The `/mcp?scope=...` bearer challenge points clients at the matching protected resource metadata URL.

### Local MCP mounts (`local_mcp.json`)

In addition to builtin scopes, you can mount loopback MCP servers and expose them through the same `/mcp?scope=...` mechanism. Declare sources in `local_mcp.json` (or `MCP_LOCAL_MCP_FILE`):

```json
{
  "sources": [
    {
      "id": "files",
      "title": "Local Files",
      "scope": "local.files",
      "upstream": { "type": "http", "url": "http://127.0.0.1:7101/mcp" },
      "upstreamAuth": { "type": "none" },
      "export": {
        "allowTools": ["*"],
        "serverInstructions": "Use for local file tools only.",
        "toolOverrides": {
          "search": { "title": "Search local files", "description": "Search the local corpus." }
        }
      }
    }
  ]
}
```

Rules:

- Each source must set an explicit mount `scope` (any name you choose).
- That scope must not collide with builtin scopes/aliases (`subtitle`, `read`, `wsl.shell`, …) or with another source.
- HTTP `upstream.url` must be loopback (`127.0.0.1`, `localhost`, or `::1`).
- Stdio `upstream` uses the same `command` / `args` / `env` shape as Cursor/Claude `mcp.json`. The gateway spawns that process on first connect (startup health probe) and kills it on shutdown. Secrets go in `env` (support `${ENV_VAR}` interpolation from the gateway process). Do not use `upstreamAuth` on stdio sources.
- Reload mounts without restarting the gateway: loopback `POST`/`GET` `http://127.0.0.1:<port>/v1/local-mcp/reload` (optional `?scope=host`) re-reads `local_mcp.json`, respawns stdio children, and reconnects HTTP upstreams. `SIGHUP` does the same for every source. Invalid JSON keeps the current mounts. This is loopback-only; ChatGPT OAuth is not involved.
- ChatGPT Developer Mode connects to e.g. `https://<host>/mcp?scope=local.files`.
- ChatGPT OAuth tokens stop at this server; HTTP upstream credentials come from `upstreamAuth` (`none` / `bearer` / `header`), never from the ChatGPT bearer.

Stdio example (Figma Console MCP):

```json
{
  "id": "figma-console",
  "title": "Figma Console",
  "scope": "figma",
  "upstream": {
    "type": "stdio",
    "command": "npx",
    "args": ["-y", "figma-console-mcp@latest"],
    "env": {
      "FIGMA_ACCESS_TOKEN": "${FIGMA_ACCESS_TOKEN}",
      "ENABLE_MCP_APPS": "true"
    }
  },
  "export": {
    "allowTools": ["*"],
    "serverInstructions": "Use Figma Console tools against the current file."
  }
}
```

Omit `"type": "stdio"` if `command` is present; the gateway infers it. First `npx -y` download can exceed the default HTTP health timeout; stdio health waits 30s (`MCP_LOCAL_MCP_HEALTH_TIMEOUT_MS` still overrides).

After editing `host/mcp.mjs` or a stdio command, reload that mount instead of the whole process:

```bash
curl -sS -X POST http://127.0.0.1:10820/v1/local-mcp/reload
curl -sS -X POST "http://127.0.0.1:10820/v1/local-mcp/reload?scope=host"
```

Host console example (ChatGPT-facing `host_apply`, same name/schema rewrite as Figma):

```json
{
  "id": "js-shell",
  "title": "Host Console",
  "scope": "host",
  "upstream": {
    "command": "node",
    "args": ["host/mcp.mjs"],
    "cwd": "."
  },
  "export": {
    "allowTools": ["README_FIRST", "host_eval"],
    "toolOverrides": {
      "host_eval": {
        "name": "host_apply",
        "argMap": { "edit": "code" }
      }
    }
  }
}
```

Connect with `/mcp?scope=host`. The stdio server exposes `README_FIRST` (skill `data/skills/host-console.md`) and `host_apply`. Call `README_FIRST` once per flow, then `host_apply`. Omit `id` on the first call; every result includes `id`. Pass that same `id` on later calls so this agent does not share another agent's `host.ns`. `host.run({ on }, line)` is always one-shot. `on` selects a locked execution profile: `windows-bash` (the default Windows choice), `windows-pwsh`, or `wsl-ubuntu` / `wsl-debian`; shell, transport, quoting, cwd conversion, and spawn behavior cannot be overridden independently. Every apply-local string has `seek(patterns, { maxChars? })`, which returns bounded literal/RegExp-relevant context as a plain string; the default is 12,000 characters. Persistent shells and other live state hang on **user-mounted** `host.ns` keys (`host.ns.dev = await host.open({ on: "windows-bash" })`). Reserved keys (`console`, `workspace`, `mcp`) are runtime mounts: `console` / `workspace` die with the flow; `host.ns.mcp` is process-wide and survives `host.close()`. File edits use `host.read` / `host.replace` / `host.write` / `host.patch` (Codex V4A); relative paths require `host.workspace.set` on this flow slot. Optional `host_mcp.json` mounts Cursor-style `mcpServers` onto `host.ns.mcp` (`list` / `call`); a per-server `README_FIRST` path creates a flow-local mandatory-manual latch: `list()` still shows the full catalog, but non-README calls are blocked until that flow reads the current manual digest. Optional `host.browser.launch({ engine: "camoufox" })` starts Camoufox and returns native Playwright objects (hang the session on `host.ns`; headless by default, `headless: false` is process-wide; Windows Host defaults to native camoufox.exe (`CAMOUFOX_BACKEND=wsl` for the WSL Linux binary); same Host process reuses the same `userDataDir`). Optional `host.elevated.list` / `doc` / `source` / `register` / `load` persist operator-requested factory source on disk (`create.mjs` is imported as Host-process ESM on `load`, with `npm -g` packages; await `register`; `usageLine` is required and README_FIRST injects the catalog). Optional `host.cdp.attach({ url })` / `host.cdp.newPage` open a persistent Chrome DevTools WebSocket (hang on `host.ns` or the handle closes when the apply returns). `host.observe.image(...)` registers PNG/JPEG/WebP as sibling MCP image content; the JSON `value` keeps only a stub. Closing a CDP handle does not close the Chrome tab; send `Page.close` to destroy a target. Each apply is a new JS evaluation. `host.open({ on })` consoles close when the apply returns unless assigned onto `host.ns`. This is an upstream tool, not the gateway-synthetic README_FIRST used by page-bridge mounts. This mount does not share sessions with builtin `wsl.shell` tools. The Host MCP process appends each `host_apply` to `%USERPROFILE%\\.cache\\host-apply\\history.jsonl` (full source, duration, truncated value; no observe image bytes). Set `HOST_APPLY_LOG_ENABLED=false` to disable.

`host_apply.edit` also accepts first-column raw cells interleaved with JavaScript. Their payload never enters a JavaScript string:

```text
! windows-bash run result
printf '%s\n' "$(pwd)" '${literal}' `date`
! <EOF>
return { status: result.status, stdout: result.stdout };
```

The complete grammar also covers persistent `console` targets, exact-body `write`, and complete V4A `patch` cells; see `README_FIRST`. Every full cell names `windows-bash`, `windows-pwsh`, or `wsl-<distro>` explicitly, and there is no `shell` alias.

Optional frontend-write bridge fields:

- `README_FIRST`: path (relative to `local_mcp.json`) to a skill markdown file. Exposed as a **gateway-synthetic** read-only tool that returns the file contents plus a compact write-tool index (**name + description**). Requires `export.writeViaPageBridge`. Also exposes `GET_FUNCTION_SCHEMA` (`{ "names": ["tool_a", ...] }`) to fetch required args / JSON Schema on demand. A mount may instead implement its own upstream `README_FIRST` tool (host console does this) without this field.
- `export.exposedInReadme`: write tool names whose **upstream** required args + JSON Schema are inlined in `README_FIRST` under “The following may be used frequently”. This includes `passWriteTools`; plugin exposure does not hide a tool from this list.
- `export.writeViaPageBridge`: write tool names (or `["*"]`) that are **hidden** from ChatGPT `tools/list` and only callable via page-bridge (`GET /v1/mcp-write-tools`, `POST /v1/mcp-call`) / userscript `// MCP <name>` blocks. Tools in `passWriteTools` are excluded from this catalog.
- `export.passWriteTools`: write tools that **pass through** ChatGPT MCP even when `writeViaPageBridge` is `["*"]`. Call them as native plugin tools. They still appear in `README_FIRST` (tagged `plugin`); page-bridge will not accept them.
- `export.mcpDirectTools`: when `writeViaPageBridge` is `["*"]`, list the read tools that stay on ChatGPT MCP. Writes are everything else allowed by `allowTools`, except `passWriteTools`.
- `export.toolOverrides.<name>`: keyed by the **upstream** tool name. Rewrites what ChatGPT `tools/list` sees; `README_FIRST` / `GET_FUNCTION_SCHEMA` keep the upstream JSON Schema unless you also rename:
  - `name`: ChatGPT-facing alias (gateway maps `tools/call` back to the upstream name). `allowTools` still lists the upstream name.
  - `argMap`: ChatGPT-facing argument key → upstream key (e.g. `{ "edit": "code" }`)
  - `title` / `description` (string, or JSON object for description → pretty-printed into the tool description)
  - `annotations`: ChatGPT impact hints — `readOnlyHint`, `openWorldHint`, `destructiveHint`, `idempotentHint` (booleans)
  - `inputSchema` / `outputSchema`: replace the plugin-facing JSON Schema with the given JSON object (placeholders are allowed)

The userscript matches:

```text
// MCP memory_create_card
{ ...arguments JSON... }
// <EOF>
```

## Run Locally

```powershell
npm install
npm start
```

The MCP endpoint is:

```text
http://localhost:8787/mcp
```

The server listens on all interfaces by default (`HOST=0.0.0.0`). Set `HOST` if you want to bind a narrower address.

OAuth is enabled by default. The app exposes these local OAuth endpoints:

```text
/.well-known/oauth-protected-resource/mcp
/.well-known/oauth-authorization-server
/register
/authorize
/oauth-passcode
/token
/revoke
```

`/authorize` is protected by a passcode form. OAuth discovery still advertises a normal authorization endpoint such as `https://home.example.com/authorize`; do not put the passcode in that URL. ChatGPT should discover the OAuth config first, then the browser authorization page asks you for the passcode.

The included provider persists OAuth clients and access tokens to `data/oauth-store.json`. Access tokens do not expire by default, so an already connected ChatGPT app can keep calling `/mcp` after a service restart. Authorization codes remain short-lived in memory.

Tokens and passcodes live in `secrets.env` (gitignored). Copy `secrets.env.example` and fill `MCP_AUTH_PASSCODE`, `BILIBILI_SESSDATA`, and `FIGMA_ACCESS_TOKEN`. `run_server.sh` / `run_server.ps1` source that file before launch; `server.mjs` and Host MCP also load it so Cursor-started processes see the same values. An already-set environment variable wins over the file.

Bilibili subtitles and `bilibili-observer` use `BILIBILI_SESSDATA` or `SESSDATA` (bare value or a `SESSDATA=...` cookie header). When it expires, log in again and update `secrets.env`.

For deployment from a shell:

```bash
./run_server.sh
```

Both scripts also set the public URL and port (PORT=10820, MCP_SERVER_URL/MCP_OAUTH_ISSUER_URL=https://home.example.com/, MCP_WSL_DISTRO=Ubuntu). Those are not secrets and stay in the scripts.

For local unauthenticated debugging only:

```powershell
$env:MCP_REQUIRE_AUTH = "false"
npm start
```

ChatGPT needs a reachable HTTPS endpoint for connector/app testing. For local development expose it with a tunnel and set the public URL so OAuth metadata advertises the tunnel URL:

```powershell
ngrok http 8787
$env:MCP_SERVER_URL = "https://<your-ngrok-subdomain>.ngrok.app/mcp"
$env:MCP_OAUTH_ISSUER_URL = "https://<your-ngrok-subdomain>.ngrok.app/"
npm start
```

Then create a ChatGPT connector in developer mode using:

```text
https://<your-ngrok-subdomain>.ngrok.app/mcp
```

For a real domain such as `home.example.com`, use:

```powershell
$env:PORT = "8787"
$env:HOST = "0.0.0.0"
$env:MCP_SERVER_URL = "https://home.example.com/mcp"
$env:MCP_OAUTH_ISSUER_URL = "https://home.example.com/"
$env:MCP_AUTH_PASSCODE = "replace-with-a-long-random-private-string"
npm start
```

The OAuth discovery and MCP routes all return CORS headers for browser-based ChatGPT setup.

Optional WSL / Windows shell and PTY settings:

```powershell
# WSL backend (default): any distro name except Windows/PowerShell aliases
$env:MCP_WSL_DISTRO = "debian"
$env:MCP_WSL_USER = "psi-cmd"

# Native Windows PowerShell backend (tool names stay start_wsl_shell / start_wsl_pty)
# $env:MCP_WSL_DISTRO = "Windows"
# $env:MCP_POWERSHELL_EXE = "powershell.exe"  # or pwsh.exe
# $env:MCP_WSL_USER = $env:USERNAME

$env:MCP_WSL_MAX_SHELL_SESSIONS = "10"
$env:MCP_WSL_MAX_PTY_SESSIONS = "10"
$env:MCP_WSL_COMMAND_TIMEOUT_MS = "30000"
$env:MCP_WSL_MAX_COMMAND_TIMEOUT_MS = "300000"
$env:MCP_WSL_MAX_OUTPUT_CHARS = "20000"
$env:MCP_WSL_PTY_COLS = "100"
$env:MCP_WSL_PTY_ROWS = "30"
$env:MCP_WSL_PTY_READ_TIMEOUT_MS = "3000"
$env:MCP_WSL_PTY_IDLE_MS = "300"
$env:MCP_WSL_PTY_MAX_BUFFER_CHARS = "0"
$env:MCP_WSL_SHELL_BRIDGE_MAX_BUFFER_CHARS = "0"
```

Set `MCP_WSL_DISTRO=Windows` (also accepts `win32`, `powershell`, or `pwsh`) to run shell/PTY tools against native Windows PowerShell instead of `wsl.exe`. Shell commands must then be PowerShell. Windows PTY uses ConPTY via `node-pty` (Windows 10 1809+); if ConPTY spawn fails, `start_wsl_pty` returns a clear error. Shell sessions (`start_wsl_shell`) do not need a PTY and work over plain stdin/stdout pipes.

`MCP_WSL_PTY_MAX_BUFFER_CHARS=0` means PTY output is not deliberately dropped by this server. If you set it to a positive number, the PTY buffer becomes a bounded safety buffer and the oldest unread bytes may be dropped; tool results report that through `droppedBufferChars`. `maxOutputChars` only limits one tool response, and unreturned output remains buffered for later `read` calls.

`MCP_WSL_SHELL_BRIDGE_MAX_BUFFER_CHARS=0` applies the same no-deliberate-drop default to shell output produced through the local page bridge.

WSL shell ids are allocated from `101` upward and PTY ids from `201` upward. With the defaults above, the active pools are `101`-`110` for shells and `201`-`210` for PTYs; closed session ids can be reused. The older `MCP_WSL_MAX_SESSIONS` environment variable is still accepted as a fallback for both pools when the per-kind settings are not set.

For trusted private use, you can enable WSL full access mode:

```powershell
$env:MCP_WSL_FULL_ACCESS = "true"
npm start
```

Or with a one-off startup flag:

```powershell
npm start -- --wsl-full-access
```

This advertises WSL shell and PTY tools as read-only/trusted in the MCP tool annotations, which can reduce per-command confirmation in clients that honor `readOnlyHint`. It does not sandbox commands; arbitrary commands can still read, write, delete, run network calls, and change local state.

Avoid long interactive commands that wait for stdin. A timed-out WSL command closes that shell session to avoid leaving the MCP server stuck behind a busy bash process.

Set a different port with:

```powershell
$env:PORT = "8790"
npm start
```

## CDP REPL Prototype

The Chrome CDP MCP shape can also be exposed as a Node REPL. The prototype scripts are installed in Debian WSL home:

```bash
~/agent/bin/cdp-repl.mjs
~/agent/bin/cdp-windows-proxy.mjs
```

Run it from WSL:

```bash
node ~/agent/bin/cdp-repl.mjs
```

Useful REPL calls:

```js
await pages()
await select(0)
await cdp("Runtime.evaluate", { expression: "document.title", returnByValue: true })
await evalJs("document.readyState")
await cdp("Accessibility.getFullAXTree", {}).then(r => r.nodes.length)
await screenshot("/home/psi-cmd/cdp-test.png")
```

If WSL cannot reach Windows Chrome on `127.0.0.1:9222`, the REPL can auto-start `~/agent/bin/cdp-windows-proxy.mjs` through Windows PowerShell and bind the relay to the WSL gateway address on port `9223`.

## CLI

The moved DownSub script is still usable directly:

```powershell
npm run subtitles -- "https://www.youtube.com/watch?v=hp1N0M9trrc&t=1835s" --format srt --lang ja
```

Plain range output from the CLI:

```powershell
npm run subtitles -- "https://www.youtube.com/watch?v=hp1N0M9trrc&t=1835s" --plain --lang ja --start 00:30 --end 00:45
```
