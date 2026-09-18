# Gateway and local MCP mounts

`server.mjs` owns Express, OAuth routes, CORS, MCP HTTP transport, startup, and shutdown. Implementation details live under `gateway/`:

- `tools-server.mjs` assembles the MCP server and enforces tool scopes.
- `local-mcp/config.mjs` validates `local_mcp.json` and resolves repository-relative paths.
- `local-mcp/gateway.mjs` manages southbound clients, catalog rewrites, and tool proxying.
- `oauth/` contains provider storage and discovery helpers.
- `logging/` contains HTTP access and page-bridge JSONL logging.
- `article/` contains article PDF and structured-content tool handlers.
- `wsl-tools.mjs` owns WSL/Windows shell and PTY sessions.
- `http-forward.mjs` provides generic configured HTTP/Upgrade forwarding to loopback services. It has no HostLink-specific behavior.

## HostLink reverse profiles

The Host stdio child starts its own loopback HTTP sidecar. That sidecar serves the bootstrap files and owns a standard WebSocket endpoint at `/host-link/connect`; after the WebSocket handshake, Host interprets WebSocket payload bytes as the HostLink stream. A target machine declares its own profile name and, while the connection is alive, that name appears automatically in every Host flow's `host.profiles.list()`. `run`/`console` use the stream directly; raw-bang `write`/`patch` are encoded and lowered through that same remote shell rather than adding a separate file-transfer protocol.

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
/host-link/connect      # WebSocket endpoint
/host-link/bin/<target> # optional native bootstrap helper
```

Run a downloaded script with the desired profile name, for example `sh connect.sh lab-pc` or `./connect.ps1 lab-pc`. Unix bootstrap prefers `websocat` when it exists; otherwise `connect.sh` falls back to a WebSocket client implemented entirely with the Python 3 standard library and launches `/bin/sh` behind it. This keeps old Alpine/iSH usable with `apk add python3` and no pip packages. If neither dependency exists, clean macOS machines may use a Host-published native helper: the script detects `Darwin arm64` / `Darwin x86_64`, downloads the matching helper into `mktemp -d`, verifies the SHA-256 embedded in that generated script, executes it, and removes the temporary directory when the bootstrap exits. The helper dynamically links macOS Foundation for TLS/WebSocket and therefore does not require Python, Homebrew, Xcode, or another runtime on the target machine. Windows PowerShell uses the built-in .NET `ClientWebSocket`.

Native helpers are deliberately a Host concern, not a Gateway concern. Build the Darwin artifacts on macOS with `host/native/build-darwin.sh all`; by default they are read from `host/native-bin/` at Host sidecar startup, or `HOST_LINK_NATIVE_DIR` can point at another artifact directory. Host computes each binary's SHA-256 at startup and only advertises architectures whose artifact actually exists. The generic Gateway forwards helper GETs and WebSocket Upgrade traffic under `/host-link` unchanged.

The bootstrap scripts derive their `/host-link/connect` URL inside Host from the incoming request, including `X-Forwarded-Proto` / `X-Forwarded-Host` preserved by the generic gateway proxy.

## Scopes

Builtin OAuth scopes are:

- `wsl.shell` for session discovery, creation, reads, close, resize, and interrupt.
- `wsl.shell.control` for `run_wsl_shell_command` and `write_wsl_pty`.
- `read` for the unified session-output reader.
- `article_pdf` for PDF job start, wait, and cancel.
- `article_content` for structured article start, wait, get, and cancel.

No `scope` query means no tools are exposed. Repeated and comma-separated values are accepted. Tool descriptors retain action-specific security metadata, and calls are checked independently of catalog exposure.

## `local_mcp.json`

Each source declares a unique non-builtin `scope` and either a loopback HTTP upstream or a stdio command. Top-level `httpForwards` optionally maps public path prefixes to loopback HTTP origins; request paths are preserved and standard WebSocket Upgrade traffic is proxied transparently. The default file remains at the repository root; override it with `MCP_LOCAL_MCP_FILE`.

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

## Shell and article tools

WSL shell and PTY sessions persist while the gateway process is alive, but are not restored after restart. Shell IDs start at `101`; PTY IDs start at `201`. `MCP_WSL_DISTRO=Windows` selects native PowerShell/ConPTY while retaining the public WSL tool names.

Article PDF and structured-content tools share one `zotero-pdf-downloader` runtime and browser session. Start a job, poll its wait tool, and page completed structured content with `article_content_get` rather than requesting an entire paper in one response.
