# Gateway and its MCP mounts

`server.mjs` owns Express, OAuth routes, CORS, MCP HTTP transport, startup, and shutdown. Implementation details live under `gateway/`:

- `tools-server.mjs` assembles the MCP server and enforces tool scopes.
- `mcp/config.mjs` validates `gateway_mcp.json` and resolves repository-relative paths.
- `mcp/gateway.mjs` manages southbound clients, catalog rewrites, and tool proxying.
- `oauth/` contains provider storage and discovery helpers.
- `logging/` contains HTTP access JSONL logging.
- `http-forward.mjs` provides generic configured HTTP and WebSocket forwarding to loopback services, through httpxy. It has no HostLink-specific behavior.

## MCP icon

The public `GET /assets/host-icon.png` serves the transparent 64×64 Host icon without MCP authentication. MCP server metadata uses its absolute same-origin HTTPS URL when `MCP_PUBLIC_ORIGIN` is HTTPS; plain HTTP, loopback discovery and direct stdio use the same PNG as an embedded data URI. The icon has no theme restriction. Clients decide whether and where to render it.

## HostLink reverse profiles

This section covers how the gateway and the Host sidecar serve HostLink. The protocol and runtime internals of each profile kind are in [hostlink.md](hostlink.md).

The Host stdio child starts its own loopback HTTP sidecar. That sidecar serves bootstrap files and owns a standard WebSocket endpoint at `/host-link/connect`. A reverse client connects with the `hostlink.v2` WebSocket subprotocol and registers, in its first `hostlink.hello` message, either a multiplexed shell execution world (`kind: "shell"`) or an already-running interactive execution realm (`kind: "exec"`). While the connection is alive, the chosen profile name appears automatically in every Host flow's `host.profiles.list()`. Shell `run`/`console` are independent channels on the same connection, and file operations use the connection's file RPC. Interactive profiles execute source inside the registered realm itself and do not create a child interpreter on the Host side.

The gateway's HTTP forwarder appends the connecting address to `X-Forwarded-For` on every forwarded request. The sidecar uses that to tell a connection through the gateway, which must authenticate (a pairing code by default, or `HOST_LINK_PASSWORD`), from a direct local one, which needs nothing; see Authentication in [hostlink.md](hostlink.md).

HostLink transport does not own the target scheduler. Independent logical operations may remain in flight concurrently and are correlated by request id or channel; results may complete out of order. Serialization, main/UI-thread affinity, or other ordering constraints belong to the target runtime or to one logical stream, not to the connection.

The gateway does not know the HostLink protocol. The built-in Host mount (`host/gateway-mount.mjs`, which `server.mjs` hands to the gateway as config defaults) adds a generic HTTP forward from the public `/host-link` prefix to the Host sidecar's loopback origin and starts the stdio Host child with the same port: 8792, or `HOST_LINK_HTTP_PORT` when set. A `gateway_mcp.json` that defines the `/host-link` forward or the `host` scope replaces that entry.

Bootstrap files are served without MCP/OAuth protocol involvement:

```text
/host-link/connect.sh
/host-link/connect.ps1
/host-link/connect.cmd
/host-link/exec.js?profile=<name> # copy/paste JavaScript interactive bootstrap
/host-link/exec.py?profile=<name> # copy/paste Python interactive bootstrap
/host-link/exec.wl?profile=<name> # copy/paste Wolfram Language interactive bootstrap
/host-link/exec-http     # HTTPS long-poll execution transport
/host-link/connect      # WebSocket endpoint
/host-link/bin/<target> # optional native bootstrap helper
```

`exec.js` is intended to be copied into a JavaScript interactive environment such as a browser console. The generated bootstrap creates an evaluator closure at the paste site, opens an outbound WebSocket, and registers that live realm as a Host profile. Executions therefore see the objects and bindings visible to that evaluator instead of running in a new Node process. Execute messages are dispatched independently rather than chained by HostLink, so asynchronous evaluations may overlap; the JavaScript event loop still determines actual interleaving. The bootstrap reconnects the network transport automatically while retaining the same evaluator closure; if the underlying realm is destroyed (for example by a page reload), the profile disappears. Host `run` results may include a JSON-safe `value` in addition to stdout/stderr/status. Environments whose network policy blocks the WebSocket need another implantation/relay mechanism, but the execution protocol itself does not depend on CDP.

`exec.py` is a single pasteable `exec(...)` expression whose payload uses only the Python standard library. It captures the paste site's `globals()` and `locals()`, implements the outbound WebSocket client with `socket`/`ssl`, and registers the namespace as a `language: "python"` interactive profile. Module-level and ordinary IPython-style user namespaces preserve remote assignments naturally. One daemon thread receives network messages and, by default, dispatches each execute request to its own worker thread; thread-local stdout/stderr routing keeps concurrent results isolated. Embedded hosts whose APIs require their main/UI thread may define a callable `__hostlink_dispatch__` before pasting the bootstrap. The dispatcher receives a zero-argument callback and becomes the host-specific scheduler boundary. The returned `__hostlink__` handle exposes `connected`, `last_error`, `execution_mode`, and `close()` for diagnostics. Function-local CPython fast-locals are not promised to behave like a module namespace across versions.

`exec.wl` registers the current Wolfram kernel through the generic `/host-link/exec-http` HTTPS long-poll transport. Registration creates one session, then the bootstrap maintains four independent `URLSubmit` poll lanes by default. This lets the transport deliver multiple execute requests without a link-level queue; Wolfram's own callback/kernel scheduler still decides whether evaluations overlap or run serially. `BodyReceived` evaluates source under the `$Context` and `$ContextPath` captured at bootstrap time. Ordinary JSON-compatible values are returned directly. Exact or held symbolic expressions are preserved as `{type:"wolfram-expression", inputForm:"..."}` rather than being numerically or structurally lowered for transport. The bootstrap stores its diagnostic handle in `$HostLink`; `$HostLink["state"][]` reports its session state and poll-lane count, and `$HostLink["close"][]` stops polling and closes the server-side profile. The HTTP execution transport is language-neutral and can service several concurrent poll waiters for runtimes with reliable HTTPS but no reliable WebSocket surface.

Run a downloaded script with the desired profile name, for example `sh connect.sh lab-pc`, `connect.cmd win-re`, or `./connect.ps1 lab-pc`. On macOS and Linux `connect.sh` prefers a usable Python 3 and otherwise uses the native macOS helper when published; without either it stops with a message. Under Git Bash, MSYS2 or Cygwin it runs the native `windows-x86_64` helper that `connect.cmd` uses, with `HOSTLINK_SHELL` set to that environment's bash, so the profile is a `sh` shell. Windows `connect.ps1` continues to use .NET `ClientWebSocket`; `connect.cmd` is now independent of PowerShell and uses the native `windows-x86_64` helper, which launches `cmd.exe` shells in kill-on-close Job Objects and serves file RPC. That makes the cmd bootstrap suitable for WinPE/WinRE and other minimal Windows environments without PowerShell, Node.js, or Python.

Native helpers are deliberately a Host concern, not a Gateway concern. Build Darwin artifacts with `host/link/native/build-darwin.sh all` and the Windows x64 artifact with `host/link/native/build-windows.cmd`; artifacts are named for the native protocol version: `darwin-arm64.v5`, `darwin-x86_64.v5`, and `windows-x86_64.v5.exe`. The Darwin helpers must be built on a Mac. HostLink through the Cloudflare-proxied origin is slow for every client: a short command takes about a second instead of tens of milliseconds, and from some networks file transfers stall. Clients that can reach the Host directly (LAN or home broadband address) should use that origin. The helper directory is scanned and artifacts are hashed on each bootstrap/helper HTTP request, so adding or replacing a protocol-versioned helper under `host/link/native-bin/` (or `HOST_LINK_NATIVE_DIR`) does not require a Host sidecar restart. Bootstrap templates under `host/link/scripts/` are likewise read on demand, so edits to the connect scripts take effect on the next request. The generic Gateway continues to forward helper GETs and WebSocket Upgrade traffic under `/host-link` unchanged.

The bootstrap scripts derive their HostLink URLs inside Host from the incoming request. `X-Forwarded-Proto` / `X-Forwarded-Host` preserved by the generic gateway proxy take precedence so alternate proxy names keep working; without forwarded headers, Host falls back to the same canonical `MCP_PUBLIC_ORIGIN` used by MCP and OAuth before falling back to the direct request host.

## Scopes

The gateway has no builtin tools or builtin OAuth scopes; every scope is a mount scope from `gateway_mcp.json` or the built-in Host mount.

The `scope` query selects the mounts visible to a request. Repeated and comma-separated values are accepted. With no selected scopes the gateway uses the token's scopes. A request with neither sees no tools. The gateway checks the resolved mount's grant before forwarding each call.

## Local clients

The gateway has one listener. Coding agents and other clients on the same machine use it like any other client, at `http://127.0.0.1:10820/mcp?scope=<scope>`, and authenticate with the local token: `Authorization: Bearer <token>`, where the token is the content of `data/local-token` in the operator root. The gateway creates that file when it first starts and keeps it; `npm run host:token -- local` prints it and `-- local --rotate` replaces it, and the gateway follows a rotation without a restart. The local token grants every mount, and `?scope=` selects the catalog as for any token. The gateway does not trust a request for its source address, because a tunnel or reverse proxy on the same machine delivers internet requests from `127.0.0.1` too. The same route answers both protocol eras through the MCP TypeScript SDK v2: requests that carry the `2026-07-28` per-request `_meta` envelope (including `server/discover`) go to the SDK's handler, and 2025-era requests get stateless JSON answers as before. Upstream tools are relayed as they list themselves: their JSON Schema, annotations and `_meta` pass through unchanged, and the gateway adds the mount's OAuth scope and origin under `_meta`.

## `gateway_mcp.json`

Each source declares a unique `scope` and either a loopback HTTP upstream or a stdio command. Top-level `httpForwards` optionally maps public path prefixes to loopback HTTP origins; request paths are preserved by default and standard WebSocket Upgrade traffic is proxied transparently. Set `stripPrefix: true` on a route to remove its public prefix for both HTTP and Upgrade requests (`/pi-web` and `/pi-web/` become `/`, `/pi-web/api/x?q=1` becomes `/api/x?q=1`). This does not rewrite response bodies, redirects, or cookies. The default file is `gateway_mcp.json` in the operator root; override it with `MCP_GATEWAY_MCP_FILE`.

### Pi Web in WSL

The checked-in forwards expose `/pi-web` at Pi Web's default `http://127.0.0.1:30141` through WSL localhost forwarding. Start Pi Web separately inside WSL:

```bash
PI_WEB_ALLOWED_HOSTS=<your-public-host> pi-web --no-open
```

Include any other public proxy hostnames in `PI_WEB_ALLOWED_HOSTS` (comma-separated). The gateway does not manage the Pi Web process or apply MCP OAuth to HTTP forwards; Pi Web's own `PI_WEB_PASSWORD` controls its authentication.

Pi Web 0.16.0 is built for the origin root: its scripts, API calls and public assets use absolute paths. The config therefore also forwards `/_next`, `/api`, `/login`, `/icons`, `/favicon.ico`, `/provider-icons.svg`, `/manifest.webmanifest`, `/sw.js`, and `/offline.html` to the same port. Reserve those paths for Pi Web. The gateway root remains its health page; upstream links that navigate to `/` (including PWA launch and default post-login destinations) reach that page. Use `/login?next=/pi-web` for password login. A fully isolated subpath, including PWA links, requires upstream base-path support.

`gateway_mcp.json` is optional. Without it the gateway serves only the built-in Host mount; the file's sources and forwards are added next to it, and `"builtinMounts": false` at the top of the file leaves it out. A source that fails validation is skipped with a warning while valid sources remain mounted. If the file itself or its top-level configuration is invalid, the gateway warns and starts with the built-in mount only.

```json
{
  "sources": [
    {
      "id": "files",
      "title": "Local Files",
      "scope": "local.files",
      "upstream": { "type": "http", "url": "http://127.0.0.1:7101/mcp" },
      "upstreamAuth": { "type": "none" },
      "export": { "allowTools": ["*"] }
    }
  ]
}
```

HTTP upstreams must be loopback. Stdio upstreams accept Cursor-style `command`, `args`, `env`, and `cwd`; `${ENV_VAR}` interpolation uses the gateway environment. Client bearer tokens never pass through to an upstream. HTTP credentials use `upstreamAuth` (`none`, `bearer`, or `header`); stdio sources do not use it.

The HTTP listener starts before catalog warmup. A successful `/healthz` response means
the gateway is listening. Each upstream warms up independently and logs its result
as it finishes. Requests that need a pending catalog join the existing connection and listing.

Gateway-owned stdio sources may opt into supervision with
`"ensure": { "restart": true, "disconnectHint": "..." }`. Unexpected child exits and
catalog request timeouts before the first successful listing evict the session, close its transport, and start one replacement.
Once loaded, the catalog stays available while a single refresh runs in the background.
A refresh timeout keeps the previous catalog and the upstream's in-process state.
Cancellation-only MCP requests are acknowledged without fetching or refreshing the catalog.
An individual `tools/call` timeout does not retire a healthy upstream or discard its
in-process state: the operation's outcome is unknown and it is never replayed automatically.
`disconnectHint` is optional; when set, it is appended to the failure without replacing the
original MCP error code. Intentional closes do not
invoke the supervisor: config reload keeps using its existing probe/restart path, while normal
gateway shutdown does not start a replacement.

An owning source may set `requestTimeoutMs` for forwarded `tools/call` requests
(positive integer, at most 2147483647 ms; omitted uses the SDK's 60000 ms default).
Shared mounts inherit the owner's limit. Host uses 900000 ms so bounded external
waits can outlive its separately paused local JavaScript deadline. This is a total
request wall-clock limit, not the Host `timeout` argument or a capability's own
operation timeout. It does not disable those bounds, guarantee rollback on timeout,
or change the deadline of the client calling the gateway. Zero/null/Infinity do not
disable the SDK timer and are rejected; no progress-reset or retry loop is added.

A source with `"shareUpstreamWith": "<owner scope>"` reuses the owner's upstream session
instead of starting its own. It omits `upstream`/`upstreamAuth` and takes the owner's (if it states
them, they must match the owner's), and it exposes only its own `export` selection. Because the process is shared, a sharing source cannot change
how the upstream starts. It can instead declare `upstreamMeta`, an object the gateway attaches
unchanged as `_meta` on every `tools/call` it forwards for that mount. The gateway does not
interpret it; the upstream uses it to tell which mount a call came through.

A health check probes each selected upstream once and reports the exported tool names
for each selected mount. Restarting any sharing mount restarts the owner's session
once for the whole group. All mounts in that group lose the old process state.

### Host realms

Host reads `upstreamMeta["host/realm"]` to serve a narrowed view of the same Host process
under its own scope:

```json
{
  "id": "host-project",
  "scope": "host.project",
  "shareUpstreamWith": "host",
  "upstreamMeta": {
    "host/realm": {
      "name": "project",
      "README_FIRST": "skills/realms/project.md",
      "workspace": { "on": "windows-bash", "cwd": "C:/src/project" }
    }
  },
  "export": { "allowTools": ["README_FIRST", "host_apply"] }
}
```

- `README_FIRST` (relative to the Host repository root) replaces the Host manual. It may use
  `{{elevated_catalog}}` for the whole catalog or `{{elevated_catalog:gitnexus,mail}}` for
  only the named capabilities. This trims the manual only; `host.elevated` still loads any
  capability. Without a `## Pinned invariants` section, a repeated `README_FIRST` returns the
  whole manual instead of the pinned section.
- `workspace` is pinned at the start of every apply. In a realm flow `host.workspace` has only
  `get()`.
- A realm call without `id` allocates a flow of that realm; with an `id` it adopts that flow into
  the realm, so its next `README_FIRST` returns the realm manual in full. Set `"strict": true` to
  accept only flows created in the realm (others fail with `HOST_REALM_FLOW_MISMATCH`). The
  binding is stored in `.cache/host-realms.json` and belongs to the flow, so the flow keeps its
  realm even when it is later reached through the full `host` scope.
- A realm and `host` both name their tools `README_FIRST`/`host_apply`; one connector request
  should mount only one of them, or rename one through `toolOverrides`.

A realm shapes what an agent is told and where it starts. It is not a security boundary: Host
code runs in `node:vm`, and shell profiles can leave the workspace. Use it for trusted agents.

The gateway watches `gateway_mcp.json` and applies it when saved, created or deleted. Changes to an upstream connection or its credentials replace that session. Export edits reuse the catalog and rebuild only the affected mount's routes. Reload probes mounts that still lack a catalog. An invalid file leaves the active mounts intact and is reported in the gateway log. To restart Host after changing its own code, call `host.restart()` from Host (see the runtime topic).

## Export controls

- `allowTools` selects the upstream tools a mount exposes (default `["*"]`).
- `toolOverrides` can change the northbound name, title, description, annotations, argument names, or displayed schema while calls are mapped back to the upstream contract.

`tools/list` requires all visible catalogs and rejects duplicate public names. `tools/call` looks up only the requested name. A failure or duplicate elsewhere leaves that call available if the other mounts can be ruled out. The gateway loads missing candidate catalogs concurrently, once per upstream. A wildcard mount that could export the name must respond before the gateway can rule out a conflict.

## Retired tools

The former `wsl.shell`, `wsl.shell.control`, and `read` shell/PTY tools were retired in favour of the Host console (`scope=host`).

The former builtin article tools (`article_pdf_*`, `article_content_*` under the `article_pdf` / `article_content` scopes) were removed together with the gateway's `zotero-pdf-downloader` dependency. That project is archived; the gateway no longer bundles domain tools.
