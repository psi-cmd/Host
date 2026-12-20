# Operations

## Secrets and startup

Copy `secrets.env.example` to ignored `secrets.env`. The HTTP server and Host MCP load the same file; an already-set environment variable wins.

Deployment files (`secrets.env`, `gateway_mcp.json`, `host_mcp.json`, `data/`, `.cache/`, the default `host-elevated/` capability directory) live in the operator root, which is this checkout unless `HOST_HOME` points elsewhere. `HOST_ELEVATED_PATH` adds further read-only capability directories (separated by `;` on Windows, `:` elsewhere). See "Package root and operator root" in [architecture.md](architecture.md).

`gateway_mcp.json` and `host_mcp.json` are optional. Without them the gateway mounts Host at scope `host` and forwards `/host-link` to its sidecar on port 8792 (`HOST_LINK_HTTP_PORT` changes the port). `gateway_mcp.example.json` adds a project realm and another MCP server to that; `host_mcp.example.json` shows the MCP servers Host code can call. A test keeps both examples valid.

```powershell
npm install
Copy-Item secrets.env.example secrets.env
node --run start
```

```bash
npm install
node --run start
```

The server defaults to port `10820`. `node --run start` (Node.js 22+) and `npm start` execute the same `node server.mjs` command. Output goes to the terminal; redirect stdout/stderr or use your service manager if file logs or background execution are desired. Set the deployment's public origin with `MCP_PUBLIC_ORIGIN` (usually in `secrets.env`); MCP, OAuth, and HostLink public URLs are derived from that one origin.

The gateway listens on `HOST=127.0.0.1` by default, so only this machine can reach it. A local tunnel or reverse proxy (cloudflared, nginx, Caddy) can forward to that address unchanged. Set `HOST=::` (IPv6 and IPv4) or `HOST=0.0.0.0` (IPv4 only) to accept other machines directly. The gateway refuses to start when it could be reached from another machine without a passcode: when `HOST` is not a loopback address or `MCP_PUBLIC_ORIGIN` names another host, `MCP_AUTH_PASSCODE` must be set and authentication must stay on. All entry points respect explicit `HOST` and `PORT` settings. Run `node --run start` from the package directory (or one of its subdirectories); from another directory, use `node <path-to-Host>/server.mjs` or `npm --prefix <path-to-Host> start`.

## OAuth

OAuth is enabled by default; [security.md](security.md) lists what Host guards and what the deployer owns. Discovery, dynamic registration, authorization, token, and revocation routes are served by the gateway. `/authorize` displays a passcode form; the passcode belongs in `secrets.env`, not in the public issuer URL. It is the one secret on the public endpoint that a person could guess, so make it long and random, for example `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`. Wrong passcodes are limited to 5 per client address in 15 minutes; successful sign-ins do not count.

### Token lifetimes

An OAuth access token expires after `MCP_ACCESS_TOKEN_TTL` (default `1h`) and comes with a refresh token. The client trades the refresh token for a new pair before the access token runs out; each trade replaces the refresh token, so a copy used after the client's own use is refused. A refresh token lapses only when it goes unused for `MCP_REFRESH_TOKEN_IDLE` (default `30d`), so a client in regular use never asks for the passcode again. Durations are written as `30m`, `1h` or `30d`; `never` (or `0`) turns either limit off, and access tokens that never expire are issued without a refresh token. Tokens issued before this setting existed keep working until they are revoked or the OAuth store is cleared.

A program that can only send a fixed `Authorization: Bearer` header should use a client token or the local token rather than a copied OAuth access token, which expires.

### Client tokens

For a client that cannot open a browser, issue one token per client on the **receiving gateway**. Use the same operator account, `HOST_HOME`, `MCP_PUBLIC_ORIGIN`, and OAuth store settings as the running service. Keep authentication enabled and set a strong `MCP_AUTH_PASSCODE` before exposing the gateway. Issuing a token leaves web OAuth available. An empty passcode allows OAuth authorization without a password, which is why the gateway does not start with one unless it is reachable only from this machine.

```sh
node --run host:token -- issue --name build-worker --scope host --ttl 7d
node --run host:token -- issue --name always-on --scope host --ttl never
node --run host:token -- list
node --run host:token -- revoke <id>
```

### Local token

Clients on the Host machine (coding agents, `npm run host:approve`, the Blender and Houdini add-ons, Host's own consoles) authenticate with the local token in `data/local-token` (`HOST_LOCAL_TOKEN_FILE` moves it). The gateway creates it at first start with permissions for this account only; on Windows that relies on the operator root being inside your user profile, and the gateway warns when it is not. The token does not expire. Print it, or replace it and refuse the old one:

```sh
node --run host:token -- local
node --run host:token -- local --rotate
```

Codex can read it from an environment variable:

```toml
[mcp_servers.host]
url = "http://127.0.0.1:10820/mcp?scope=host"
bearer_token_env_var = "HOST_LOCAL_TOKEN"
```

The gateway gives the Host it mounts `HOST_GATEWAY_URL` and `HOST_LOCAL_TOKEN_FILE`, so local add-ons reach the gateway with the token. A Host source defined in `gateway_mcp.json` without them falls back to `PORT` and `HOST`, then `http://127.0.0.1:10820`.

`issue` prints the secret once to stdout. Capture it in the client's secret store. Send it as `Authorization: Bearer <token>` on requests to `https://your-host.example/mcp?scope=host`. Use HTTPS outside loopback and keep secrets out of URLs, command arguments and logs. See [remote Host setup](setup/profiles.md#remote-execution) to connect another Host.

Each token grants access to one configured mount (default `host`) at the configured MCP URL. **The Host mount allows code execution as the Host account.** Duration defaults to 30 days. Use positive whole minutes, hours or days (`30m`, `12h`, `7d`) up to 365 days. Tokens have no refresh token. To rotate, issue a replacement, update the client, then revoke the old ID.

`list` shows IDs and grant metadata including expiry. The gateway stores a digest and metadata in `<MCP_OAUTH_STORE_FILE>.tokens/` (default `data/oauth-store.json.tokens/`). Restrict write access to the operator. Issuance and revocation take effect on the next request without a restart. Revocation does not stop work already running.

### Reverse proxies

The gateway sees the address that connected to it. When it sits behind a reverse proxy, every request comes from the proxy, so name the proxy in `MCP_TRUST_PROXY` and the client address is taken from `X-Forwarded-For` instead (this is Express's `trust proxy`). The value is a comma-separated list:

- `loopback` for a proxy on the same machine: a `cloudflared` tunnel, nginx, Caddy.
- `cloudflare` for a gateway reached directly through Cloudflare's proxy (Cloudflare's published address ranges).
- `uniquelocal`, `linklocal`, IP addresses or CIDR ranges for other proxies.

Leave it empty when clients connect directly. Never list addresses you do not control: a trusted proxy can claim any client address. The access log (`data/mcp-http.log.jsonl`) records both the resolved client (`ip`) and the connecting address (`peer`).

The gateway does not ban addresses itself. To block scanners or repeated failures, use the proxy's own firewall (for example Cloudflare's WAF rules) or a log-based tool such as fail2ban or CrowdSec reading the access log.

OAuth clients and access tokens persist at `data/oauth-store.json` by default. Authorization codes remain short-lived and in memory. `MCP_PUBLIC_ORIGIN` is the canonical public URL setting. The older `MCP_SERVER_URL`, `MCP_PUBLIC_URL`, and `MCP_OAUTH_ISSUER_URL` variables are accepted only as compatibility fallbacks and are reduced to their origin before any public URL is derived.

For local unauthenticated debugging only (the gateway refuses this unless `HOST` is loopback and `MCP_PUBLIC_ORIGIN` is unset or local):

```powershell
$env:MCP_REQUIRE_AUTH = "false"
npm start
```

Remote MCP clients such as ChatGPT connectors require a reachable HTTPS endpoint. Point `MCP_PUBLIC_ORIGIN` at a tunnel or real domain before starting the server.

## Runtime state

- `data/oauth-store.json` — persistent OAuth clients and tokens.
- `data/mcp-http.log.jsonl` — MCP HTTP access summaries without authorization values.
- `.cache/host-apply/history.jsonl` — Host apply history (rotated into `history-<UTC>.jsonl` archives at `HOST_APPLY_LOG_MAX_BYTES`, default 64 MiB).
- `.cache/host-mail/history.jsonl` — persistent Host receive-mail history.
- `.cache/host-elevated/<name>/` — ignored project capability runtime data.
- `.cache/browser-profiles/<engine>/<name>/` — `host.browser` profiles (cookies, logins); `main` is the default. See [docs/setup/browser.md](setup/browser.md).
- `secrets.env` — ignored credentials and local tokens.

Gateway data (`data/oauth-store.json`, `data/mcp-http.log.jsonl`) is anchored to the operator root too; the paths are set in `gateway/config.mjs`.

Logins and other state in `.cache/` are lost when the operator root is deleted: re-cloning the checkout, or `git clean -fdX`, which removes ignored files. For a long-lived deployment, set `HOST_HOME` to a stable folder outside the checkout (for example `%LOCALAPPDATA%\Host`) and move `secrets.env`, the MCP configuration files, `data/` and `.cache/` there. Do not keep the operator root in a OneDrive-synced folder: browser profiles are large, change constantly and are locked while a browser runs.

## Tracing

Tracing is off by default. Set `HOST_OTEL_TRACES_FILE` in `secrets.env` to a file path, relative to the operator root or absolute (for example `data/otel-traces.jsonl`), and restart the gateway to turn it on; the gateway passes the setting to its Host. Only then is the OpenTelemetry SDK loaded. Every MCP request that the gateway or Host sends or answers is then written to that file as one JSON object per line: service (`host-gateway` or `host`), span name such as `tools/call host_apply`, kind, trace and span ids, start, duration in milliseconds, status and the MCP SDK's attributes. Tool arguments and results are not recorded.

The gateway passes the W3C trace context to Host in each request's `_meta`, so one call through the gateway shows up as a gateway server span, a gateway client span and a Host server span with the same trace id, and each `host_apply` record in the apply history carries that `traceId`. Only trace context crosses to upstreams, never W3C baggage. The file grows without rotation: turn tracing off, or remove the file, when the investigation is over.

## Host defaults

`MCP_WSL_USER`, `MCP_WSL_COMMAND_TIMEOUT_MS`, `MCP_WSL_MAX_COMMAND_TIMEOUT_MS`, and `MCP_WSL_MAX_OUTPUT_CHARS` (read by `host/defaults.mjs`) still set the Host console's default WSL user, command deadline, deadline ceiling, and output cap. The gateway no longer runs its own shell or PTY sessions.

## Verification

```text
npm test
```

For startup checks, import the modules without opening listeners, start `host/mcp.mjs` as stdio, and run the CDP REPL with `--help` or its documented interactive entry. Keep disposable captures under `.scratch/` and remove them when finished.
