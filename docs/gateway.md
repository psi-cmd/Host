# Gateway and local MCP mounts

`server.mjs` owns Express, OAuth routes, CORS, MCP HTTP transport, startup, and shutdown. Implementation details live under `gateway/`:

- `tools-server.mjs` assembles the MCP server and enforces tool scopes.
- `local-mcp/config.mjs` validates `local_mcp.json` and resolves repository-relative paths.
- `local-mcp/gateway.mjs` manages southbound clients, catalog rewrites, and tool proxying.
- `oauth/` contains provider storage and discovery helpers.
- `logging/` contains HTTP access and page-bridge JSONL logging.
- `article/` contains article PDF and structured-content tool handlers.
- `http-forward.mjs` provides generic configured HTTP/Upgrade forwarding to loopback services. It has no HostLink-specific behavior.

## HostLink reverse profiles

The Host stdio child starts its own loopback HTTP sidecar. That sidecar serves bootstrap files and owns a standard WebSocket endpoint at `/host-link/connect`. A reverse client can register either a multiplexed shell execution world (`HOSTLINK/1 SHELL <profile> <shell>`) or an already-running interactive execution realm (`HOSTLINK/1 EXEC <profile> <language>`). The server still accepts the old raw-stream `CONNECT` handshake for legacy clients, but generated shell bootstraps use `SHELL`. While the connection is alive, the chosen profile name appears automatically in every Host flow's `host.profiles.list()`. Shell `run`/`console` are independent logical streams on the same connection and raw-bang `write`/`patch` are lowered through those streams. Interactive profiles execute source inside the registered realm itself and do not create a child interpreter on the Host side.

HostLink transport does not own the target scheduler. Independent logical operations may remain in flight concurrently and are correlated by request or stream id; results may complete out of order. Serialization, main/UI-thread affinity, or other ordering constraints belong to the target runtime or to one logical stream, not to the connection.

The ChatGPT Tools APP does not know the HostLink protocol. `local_mcp.json` contains a generic HTTP-forward mapping from the public `/host-link` prefix to the Host sidecar's loopback HTTP origin. The same config gives the stdio Host child the selected local port:

```json
{
  "httpForwards": [
    { "path": "/host-link", "upstream": "http://127.0.0.1:8792" }
  ],
  "sources": [
    {
      "id": "js-shell",
      "upstream": {
        "command": "node",
        "args": ["host/mcp.mjs"],
        "env": { "HOST_LINK_HTTP_PORT": "8792" }
      }
    }
  ]
}
```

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

Run a downloaded script with the desired profile name, for example `sh connect.sh lab-pc` or `./connect.ps1 lab-pc`. Unix `connect.sh` prefers a usable Python 3 and implements the multiplexed WebSocket client entirely with the standard library; each logical stream owns an isolated `/bin/sh` process group/session rather than only the top-level shell PID. `stream.end`, cancellation, connection teardown, and normal stream completion terminate that whole process tree so descendants such as build tools cannot outlive the logical stream. Current bootstraps also advertise `single-owner-v1`: when a newer connection claims the same profile name, Host sends the older replacement-aware client `control.replaced`; that client exits instead of reconnecting, while ordinary network/server disconnects still reconnect. Once a `single-owner-v1` shell owns a profile, older SHELL clients that do not advertise the feature cannot steal the profile back. If Python 3 is unavailable, clean macOS machines may use a Host-published native multiplexing helper with the same process-group ownership and replacement semantics: the script detects `Darwin arm64` / `Darwin x86_64`, downloads the matching helper into `mktemp -d`, verifies the SHA-256 embedded in that generated script, executes it, and removes the temporary directory when the bootstrap exits. The helper dynamically links macOS Foundation for TLS/WebSocket and therefore does not require Python, Homebrew, Xcode, or another runtime on the target machine. Windows PowerShell uses the built-in .NET `ClientWebSocket`; each logical shell is assigned to a kill-on-close Job Object so cancellation tears down its descendants as one unit.

Native helpers are deliberately a Host concern, not a Gateway concern. Build the Darwin artifacts on macOS with `host/native/build-darwin.sh all`; current multiplexed/file-RPC artifacts are protocol-versioned as `darwin-arm64.v3` / `darwin-x86_64.v3`. Current clients advertise both `files-v1` and `single-owner-v1` in the SHELL handshake; older SHELL clients remain usable for shell streams but are not granted the binary file RPC and cannot replace a currently connected single-owner shell of the same name. By default artifacts are read from `host/native-bin/` at Host sidecar startup, or `HOST_LINK_NATIVE_DIR` can point at another artifact directory. Host computes each binary's SHA-256 at startup and only advertises architectures whose matching v3 artifact actually exists. The generic Gateway forwards helper GETs and WebSocket Upgrade traffic under `/host-link` unchanged.

The bootstrap scripts derive their HostLink URLs inside Host from the incoming request. `X-Forwarded-Proto` / `X-Forwarded-Host` preserved by the generic gateway proxy take precedence so alternate proxy names keep working; without forwarded headers, Host falls back to the same canonical `MCP_PUBLIC_ORIGIN` used by MCP and OAuth before falling back to the direct request host.

## Scopes

Builtin OAuth scopes are:

- `article_pdf` for PDF job start, wait, and cancel.
- `article_content` for structured article start, wait, get, and cancel.

No `scope` query means no tools are exposed. Repeated and comma-separated values are accepted. Tool descriptors retain action-specific security metadata, and calls are checked independently of catalog exposure.

## `local_mcp.json`

Each source declares a unique non-builtin `scope` and either a loopback HTTP upstream or a stdio command. Top-level `httpForwards` optionally maps public path prefixes to loopback HTTP origins; request paths are preserved and standard WebSocket Upgrade traffic is proxied transparently. The default file remains at the repository root; override it with `MCP_LOCAL_MCP_FILE`.

`local_mcp.json` is optional. A source that fails validation is skipped with a warning while valid sources remain mounted. If the file itself or its top-level configuration is invalid, the gateway warns and starts without local MCP mounts or HTTP forwards.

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

HTTP upstreams must be loopback. Stdio upstreams accept Cursor-style `command`, `args`, `env`, and `cwd`; `${ENV_VAR}` interpolation uses the gateway environment. ChatGPT bearer tokens never pass through to an upstream. HTTP credentials use `upstreamAuth` (`none`, `bearer`, or `header`); stdio sources do not use it.

Gateway-owned stdio sources may opt into supervision with
`"ensure": { "restart": true, "disconnectHint": "..." }`. Unexpected child exits and MCP
request timeouts evict the unhealthy session, close its transport, and start one replacement.
`disconnectHint` is optional; when set, it is appended to the failure without replacing the
original MCP error code. Intentional closes do not
invoke the supervisor: config reload keeps using its existing probe/restart path, while normal
gateway shutdown does not start a replacement.

Reload mounts without restarting the HTTP gateway:

```bash
curl -sS -X POST http://127.0.0.1:10820/v1/local-mcp/reload
curl -sS -X POST "http://127.0.0.1:10820/v1/local-mcp/reload?scope=host"
```

`SIGHUP` reloads all sources. Invalid configuration leaves the active mounts intact.

## Export controls

- `allowTools` selects upstream tools.
- `mcpDirectTools` keeps selected read tools on MCP when writes are bridge-routed.
- `writeViaPageBridge` hides selected writes from ChatGPT MCP and exposes them to the page bridge.
- `passWriteTools` keeps selected writes as native ChatGPT MCP tools.
- `README_FIRST` is a path relative to `local_mcp.json`; it creates a synthetic manual tool and requires `writeViaPageBridge`.
- `exposedInReadme` embeds real upstream schemas for frequently used tools.
- `toolOverrides` can change the northbound name, title, description, annotations, argument names, or displayed schema while calls are mapped back to the upstream contract.

The gateway also provides `GET_FUNCTION_SCHEMA` for fetching real schemas on demand. A source may expose its own upstream `README_FIRST` instead of using the synthetic mechanism; Host does this.

## Article tools

The former `wsl.shell`, `wsl.shell.control`, and `read` shell/PTY tools were retired in favour of the Host console (`scope=host`).

Article PDF and structured-content tools share one `zotero-pdf-downloader` runtime and browser session. Start a job, poll its wait tool, and page completed structured content with `article_content_get` rather than requesting an entire paper in one response.

Article tools are disabled unless `MCP_ARTICLE_TOOLS_ENABLED=true` is set. Enabling them requires `zotero-pdf-downloader` to be available to Node.js; it is not part of the standard dependency install.
