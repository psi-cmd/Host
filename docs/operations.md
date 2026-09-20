# Operations

## Secrets and startup

Copy `secrets.env.example` to ignored `secrets.env`. The launch wrappers, HTTP server, and Host MCP load the same file; an already-set environment variable wins.

```powershell
npm install
Copy-Item secrets.env.example secrets.env
./run_server.ps1
```

```bash
npm install
./run_server.sh
```

The wrappers retain deployment defaults for port `10820`, public origin `https://home.example.com/`, WSL distro `Ubuntu`, and log redirection. Set `MCP_PUBLIC_ORIGIN` to move the deployment to another public hostname; MCP, OAuth, and HostLink public URLs are derived from that one origin. Plain `npm start` uses the configuration defaults from `config.mjs`, including port `8787`.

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
- `.cache/host-apply/history.jsonl` — Host apply history.
- `.cache/host-mail/history.jsonl` — persistent Host receive-mail history.
- `.cache/host-elevated/<name>/` — ignored project capability runtime data.
- `secrets.env` — ignored credentials and local tokens.

Gateway data remains anchored by root `config.mjs`; Host cache paths above are anchored to the project root.

## Shell backend

`MCP_WSL_DISTRO` normally names a WSL distro. Values `Windows`, `win32`, `powershell`, or `pwsh` select native Windows PowerShell; `MCP_POWERSHELL_EXE` may select `powershell.exe` or `pwsh.exe`. Public tool names remain unchanged.

Session limits, command deadlines, output caps, and PTY sizes use the existing `MCP_WSL_*` variables. A zero PTY or bridge buffer cap means the gateway does not deliberately discard old unread output. `MCP_WSL_FULL_ACCESS=true` changes MCP impact annotations for trusted private use; it is not a sandbox.

Timed-out shell commands close their session so the server is not left behind a busy command. OAuth state persists across restart; shell and PTY sessions do not.

## Verification

```text
npm test
```

For startup checks, import the modules without opening listeners, start `host/mcp.mjs` as stdio, and run the CDP REPL with `--help` or its documented interactive entry. Keep disposable captures under `.scratch/` and remove them when finished.
