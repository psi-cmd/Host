# Gateway and local MCP mounts

`server.mjs` owns Express, OAuth routes, CORS, MCP HTTP transport, startup, and shutdown. Implementation details live under `gateway/`:

- `tools-server.mjs` assembles the MCP server and enforces tool scopes.
- `local-mcp/config.mjs` validates `local_mcp.json` and resolves repository-relative paths.
- `local-mcp/gateway.mjs` manages southbound clients, catalog rewrites, and tool proxying.
- `oauth/` contains provider storage and discovery helpers.
- `logging/` contains HTTP access and page-bridge JSONL logging.
- `article/` contains article PDF and structured-content tool handlers.
- `wsl-tools.mjs` owns WSL/Windows shell and PTY sessions.

## Scopes

Builtin OAuth scopes are:

- `wsl.shell` for session discovery, creation, reads, close, resize, and interrupt.
- `wsl.shell.control` for `run_wsl_shell_command` and `write_wsl_pty`.
- `read` for the unified session-output reader.
- `article_pdf` for PDF job start, wait, and cancel.
- `article_content` for structured article start, wait, get, and cancel.

No `scope` query means no tools are exposed. Repeated and comma-separated values are accepted. Tool descriptors retain action-specific security metadata, and calls are checked independently of catalog exposure.

## `local_mcp.json`

Each source declares a unique non-builtin `scope` and either a loopback HTTP upstream or a stdio command. The default file remains at the repository root; override it with `MCP_LOCAL_MCP_FILE`.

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
`"ensure": { "restart": true, "disconnectHint": "..." }`. Unexpected child exits evict the
dead session and start a replacement. `disconnectHint` is optional; when set, it is appended to
the disconnect error without replacing the original MCP error code. Intentional closes do not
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
