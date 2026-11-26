# Operations

## Secrets and startup

Copy `secrets.env.example` to ignored `secrets.env`. The launch wrappers, HTTP server, and Host MCP load the same file; an already-set environment variable wins.

Deployment files (`secrets.env`, `gateway_mcp.json`, `host_mcp.json`, `data/`, `.cache/`, the default `host-elevated/` capability directory) live in the operator root, which is this checkout unless `HOST_HOME` points elsewhere. `HOST_ELEVATED_PATH` adds further read-only capability directories (separated by `;` on Windows, `:` elsewhere). See "Package root and operator root" in [architecture.md](architecture.md).

`gateway_mcp.example.json` and `host_mcp.example.json` are starting points for a new deployment: copy them to `gateway_mcp.json` and `host_mcp.json` in the operator root and adjust paths, scopes, and servers. A test keeps both examples valid.

```powershell
npm install
Copy-Item secrets.env.example secrets.env
./run_server.ps1
```

```bash
npm install
./run_server.sh
```

The wrappers retain deployment defaults for port `10820`, public origin `https://home.example.com/`, and log redirection. Set `MCP_PUBLIC_ORIGIN` to move the deployment to another public hostname; MCP, OAuth, and HostLink public URLs are derived from that one origin. Plain `npm start` uses the configuration defaults from `config.mjs`, including port `8787`.

All entry points default the public listener to `HOST=::` with dual-stack support,
accepting both IPv6 and IPv4 connections. Both wrappers respect explicit `HOST`
and `PORT` settings; set `HOST=127.0.0.1` for IPv4 loopback or `HOST=0.0.0.0` for
IPv4-only service. The wrapper paths can be invoked from any working directory.
The page bridge and loopback MCP listeners keep their separate loopback defaults.

## OAuth

OAuth is enabled by default. Discovery, dynamic registration, authorization, token, and revocation routes are served by the gateway. `/authorize` displays a passcode form; the passcode belongs in `secrets.env`, not in the public issuer URL.

OAuth clients and access tokens persist at `data/oauth-store.json` by default. Authorization codes remain short-lived and in memory. `MCP_PUBLIC_ORIGIN` is the canonical public URL setting. The older `MCP_SERVER_URL`, `MCP_PUBLIC_URL`, and `MCP_OAUTH_ISSUER_URL` variables are accepted only as compatibility fallbacks and are reduced to their origin before any public URL is derived.

For local unauthenticated debugging only:

```powershell
$env:MCP_REQUIRE_AUTH = "false"
npm start
```

ChatGPT connector testing requires a reachable HTTPS endpoint. Point `MCP_PUBLIC_ORIGIN` at a tunnel or real domain before starting the server.

## Runtime state

- `data/oauth-store.json` — persistent OAuth clients and tokens.
- `data/page-bridge.log.jsonl` — page-bridge events and bounded previews.
- `data/mcp-http.log.jsonl` — MCP HTTP access summaries without authorization values.
- `.cache/host-apply/history.jsonl` — Host apply history (rotated into `history-<UTC>.jsonl` archives at `HOST_APPLY_LOG_MAX_BYTES`, default 64 MiB).
- `.cache/host-mail/history.jsonl` — persistent Host receive-mail history.
- `.cache/host-elevated/<name>/` — ignored project capability runtime data.
- `secrets.env` — ignored credentials and local tokens.

Gateway data remains anchored by root `config.mjs`; Host cache paths above are anchored to the project root.

## Host defaults

`MCP_WSL_USER`, `MCP_WSL_COMMAND_TIMEOUT_MS`, `MCP_WSL_MAX_COMMAND_TIMEOUT_MS`, and `MCP_WSL_MAX_OUTPUT_CHARS` (read by `host/defaults.mjs`) still set the Host console's default WSL user, command deadline, deadline ceiling, and output cap. The gateway no longer runs its own shell or PTY sessions.

## Verification

```text
npm test
```

For startup checks, import the modules without opening listeners, start `host/mcp.mjs` as stdio, and run the CDP REPL with `--help` or its documented interactive entry. Keep disposable captures under `.scratch/` and remove them when finished.
