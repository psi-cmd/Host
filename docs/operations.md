# Operations

For a first local connection, follow [Installation](../README.md#installation).
Use this guide to run a shared service, grant access and diagnose failures.
Read [Security](security.md) before exposing the service.

## Secrets and startup

A default local service needs no deployment files. To customize it, copy
`secrets.env.example` to `secrets.env` in the operator root if you do not
already have one. Use `Copy-Item secrets.env.example secrets.env` in PowerShell
or `cp secrets.env.example secrets.env` in Bash. Existing environment variables
take precedence for both the gateway and Host.

The [operator root](architecture.md#package-root-and-operator-root) defaults to
the checkout. Set `HOST_HOME` to keep deployment files and [runtime state](#runtime-state)
elsewhere. Run management commands as the service account with the same settings.

| Optional file | What it changes |
| --- | --- |
| [`gateway_mcp.json`](gateway.md) | Adds mounts for MCP clients and routes for web services. By default the gateway mounts Host and forwards `/host-link` to its sidecar on port 8792 (`HOST_LINK_HTTP_PORT`). |
| [`host_mcp.json`](../README.md#mcp-registration) | Adds MCP servers that Host code can call. |

Run `node --run start` or `npm start` from the installed package directory.
Both launch `node server.mjs`. From another directory use `npm --prefix <path-to-Host> start`.
Output goes to the terminal or your service manager.

## Choose how clients connect

| Client | Credential | Scope |
| --- | --- | --- |
| Trusted software running as the Host account | [Local token](#local-token) | Every mount |
| Client with interactive sign-in | [OAuth](#oauth) | Granted scopes |
| Unattended client | [Client token](#client-tokens) | One mount per token |

## Local token

At first startup the gateway creates `data/local-token` (`HOST_LOCAL_TOKEN_FILE`
overrides the path). On Windows keep the operator root under the service
account's user profile. The gateway warns if the file may be accessible to others.

For a client that accepts a bearer token directly, use `node --run host:token -- local`.
For Codex, set the variable in the terminal that will launch the client.

```powershell
$env:HOST_LOCAL_TOKEN = (node --run host:token -- local)
```

```bash
export HOST_LOCAL_TOKEN="$(node --run host:token -- local)"
```

Add this entry to the client's TOML configuration and start it from that terminal.

```toml
[mcp_servers.host]
url = "http://127.0.0.1:10820/mcp?scope=host"
bearer_token_env_var = "HOST_LOCAL_TOKEN"
```

The gateway gives the Host it mounts `HOST_GATEWAY_URL` and `HOST_LOCAL_TOKEN_FILE`, so local add-ons reach the gateway with the token. A Host source defined in `gateway_mcp.json` without them falls back to `PORT` and `HOST`, then `http://127.0.0.1:10820`.

The local token does not expire. Rotate it with `node --run host:token -- local --rotate`
and update clients using the old value. The gateway picks up the change without a restart.

## Remote access

1. Set a long random `MCP_AUTH_PASSCODE` and the public HTTPS origin, such as
   `MCP_PUBLIC_ORIGIN=https://host.example.org`, in `secrets.env`. Keep authentication
   enabled. The public origin supplies the MCP, OAuth and HostLink URLs.
2. Terminate HTTPS at a tunnel or [reverse proxy](#reverse-proxies). The default
   listener is `127.0.0.1:10820`. Keep it for a proxy on this machine.
   For direct network listeners, `HOST=::` accepts IPv6 and IPv4 and
   `HOST=0.0.0.0` accepts IPv4. A nonlocal listener or public origin requires a passcode.
3. Start the gateway and connect the client to `https://host.example.org/mcp?scope=host`.
   Complete OAuth or supply a client token. Check the [tool list](#verification).

## OAuth

OAuth is enabled by default. The gateway handles discovery, client registration,
authorization and revocation. Save the passcode in `secrets.env` and enter it
on the gateway's authorization page. Keep it out of URLs. Generate a random
value locally with `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.
The gateway limits incorrect guesses to five per client address in 15 minutes.
Successful sign-ins do not count.

### Token lifetimes

| Setting | Default | Effect |
| --- | --- | --- |
| `MCP_ACCESS_TOKEN_TTL` | `1h` | How long one access token works |
| `MCP_REFRESH_TOKEN_IDLE` | `30d` | How long a refresh token can go unused before sign-in is required |

Each refresh replaces the pair of tokens. Specify a duration such as `30m`,
`1h` or `30d`. Use `never` or `0` to disable the corresponding limit.
Nonexpiring access tokens have no refresh token. Tokens predating these
settings remain valid until revoked or the OAuth store is cleared.

A program that can only send a fixed `Authorization: Bearer` header should use a client token or the local token rather than a copied OAuth access token, which expires.

## Client tokens

Issue one token per client on the **receiving gateway**. Use the service
account and the same `HOST_HOME`, `MCP_PUBLIC_ORIGIN` and OAuth store settings.
Issuing a token leaves browser sign-in available. Keep the passcode configured
for [remote access](#remote-access).

```sh
node --run host:token -- issue --name build-worker --scope host --ttl 7d
node --run host:token -- issue --name always-on --scope host --ttl never
node --run host:token -- list
node --run host:token -- revoke <id>
```

`issue` prints the secret once to stdout. Capture it in the client's secret store. Send it as `Authorization: Bearer <token>` on requests to `https://your-host.example/mcp?scope=host`. Use HTTPS outside loopback and keep secrets out of URLs, command arguments and logs. See [remote Host setup](#connect-to-a-remote-host) to connect another Host.

Each token grants access to one configured mount (default `host`) at the configured MCP URL. **The Host mount allows code execution as the Host account.** Duration defaults to 30 days. Use positive whole minutes, hours or days (`30m`, `12h`, `7d`) up to 365 days. Tokens have no refresh token. To rotate, issue a replacement, update the client, then revoke the old ID.

`list` shows IDs and grant metadata including expiry. The gateway stores a digest and metadata in `<MCP_OAUTH_STORE_FILE>.tokens/` (default `data/oauth-store.json.tokens/`). Restrict write access to the operator. Issuance and revocation take effect on the next request without a restart. Revocation does not stop work already running.

## Reverse proxies

The gateway sees the address that connected to it. When it sits behind a reverse proxy, every request comes from the proxy, so name the proxy in `MCP_TRUST_PROXY` and the client address is taken from `X-Forwarded-For` instead (this is Express's `trust proxy`). The value is a comma-separated list:

- `loopback` for a proxy on the same machine: a `cloudflared` tunnel, nginx, Caddy.
- `cloudflare` for a gateway reached directly through Cloudflare's proxy (Cloudflare's published address ranges).
- `uniquelocal`, `linklocal`, IP addresses or CIDR ranges for other proxies.

Leave it empty when clients connect directly. Never list addresses you do not control: a trusted proxy can claim any client address. The access log (`data/mcp-http.log.jsonl`) records both the resolved client (`ip`) and the connecting address (`peer`).

The gateway does not ban addresses itself. To block scanners or repeated failures, use the proxy's own firewall (for example Cloudflare's WAF rules) or a log-based tool such as fail2ban or CrowdSec reading the access log.

## Local debugging

For local unauthenticated debugging only (the gateway refuses this unless `HOST` is loopback and `MCP_PUBLIC_ORIGIN` is unset or local):

```powershell
$env:MCP_REQUIRE_AUTH = "false"
npm start
```

## Pair a HostLink target

Use this when a machine can connect to the gateway and you want to run
commands on it. The following steps use the default pairing mode.

1. On the target, download `/host-link/connect.sh` from your trusted HTTPS
   gateway origin. On Windows use `/host-link/connect.ps1` or `/host-link/connect.cmd`.
2. On that target, run `sh connect.sh lab-pc`, `./connect.ps1 lab-pc` or
   `connect.cmd lab-pc`. Keep the process running and note the pairing code.
3. On the Host machine, run `npm run host:approve` to see pending connections.
   Check the profile and approve the code shown on your target with
   `npm run host:approve -- <code>`.
4. Ask your agent to run `return host.profiles.list()` in a Host edit.
   Look for `lab-pc`. If it is missing, check the connecting terminal and
   [authentication mode](host-link.md#authentication).

Use `npm run host:approve -- --forget lab-pc` to remove the saved device key.
See [HostLink](host-link.md#bootstrap-endpoints) for interactive runtimes.

## Connect to a remote Host

When the other machine already runs a Host service, register its MCP endpoint
on the calling machine. Each service manages its own flows.

```sh
node --run host:remote -- add host-example --url "https://remote.example/mcp?scope=host"
node --run host:remote -- list
```

Complete the OAuth prompt. For unattended use, issue a [client token](#client-tokens)
on the receiving gateway and supply it on the calling machine in `HOST_REMOTE_TOKEN`
or pipe it into the add command with `--token -`. The CLI checks the remote
endpoint before saving credentials in `.cache/host-remote/hosts.json`
(`HOST_REMOTE_FILE` overrides the path). Protect this file. Removing a profile
deletes its local credential. Revoke the token separately on the issuing gateway.

## Runtime state

- `data/oauth-store.json` — persistent OAuth clients and tokens.
- `data/mcp-http.log.jsonl` — MCP HTTP access summaries without authorization values.
- `.cache/host-apply/history.jsonl` — [Host apply history](host-console.md#protocol-history), including source code and result previews. Restrict access to the log and its archives.
- `.cache/host-mail/history.jsonl` — persistent Host receive-mail history.
- `.cache/host-elevated/<name>/` — ignored project capability runtime data.
- `.cache/browser-profiles/<engine>/<name>/` — `host.browser` profiles (cookies, logins); `main` is the default. See [browser profile locations](agent-setup/browser.md#browser-profiles).
- `secrets.env` — deployment settings and credentials. The [local token](#local-token) has its own file.

Authorization codes are short-lived and stay in memory. The gateway uses `MCP_PUBLIC_ORIGIN` for public URLs. Older deployments can supply `MCP_SERVER_URL`, `MCP_PUBLIC_URL` or `MCP_OAUTH_ISSUER_URL` as fallbacks. Only their origin is used.

Logins and other state in `.cache/` are lost when the operator root is deleted: re-cloning the checkout, or `git clean -fdX`, which removes ignored files. For a long-lived deployment, set `HOST_HOME` to a stable folder outside the checkout (for example `%LOCALAPPDATA%\Host`) and move `secrets.env`, the MCP configuration files, `data/` and `.cache/` there. Do not keep the operator root in a OneDrive-synced folder: browser profiles are large, change constantly and are locked while a browser runs.

## Tracing

Tracing is off by default. Set `HOST_OTEL_TRACES_FILE` in `secrets.env` to a file path, relative to the operator root or absolute (for example `data/otel-traces.jsonl`), and restart the gateway to turn it on; the gateway passes the setting to its Host. Only then is the OpenTelemetry SDK loaded. Every MCP request that the gateway or Host sends or answers is then written to that file as one JSON object per line: service (`host-gateway` or `host`), span name such as `tools/call host_apply`, kind, trace and span ids, start, duration in milliseconds, status and the MCP SDK's attributes. Tool arguments and results are not recorded.

The gateway passes the W3C trace context to Host in each request's `_meta`, so one call through the gateway shows up as a gateway server span, a gateway client span and a Host server span with the same trace id, and each `host_apply` record in the apply history carries that `traceId`. Only trace context crosses to upstreams, never W3C baggage. The file grows without rotation: turn tracing off, or remove the file, when the investigation is over.

## Host defaults

`MCP_WSL_USER`, `MCP_WSL_COMMAND_TIMEOUT_MS`, `MCP_WSL_MAX_COMMAND_TIMEOUT_MS`, and `MCP_WSL_MAX_OUTPUT_CHARS` (read by `host/defaults.mjs`) still set the Host console's default WSL user, command deadline, deadline ceiling, and output cap. The gateway no longer runs its own shell or PTY sessions.

## Verification

| Symptom | Check |
| --- | --- |
| No HTTP response | Open `http://127.0.0.1:10820/healthz` on the service machine. Check the listener and startup log. |
| HTTP works but tools are missing | Look for `gateway MCP health [host] UP` in the log. The listener starts before catalog warmup. Confirm the client selected `scope=host`. |
| The client lists tools but a call fails | Try the [first flow](../README.md#try-your-first-flow). Check the [apply history](host-console.md#protocol-history) for the flow ID. |
| Only one feature fails | Give the error and the [dependency setup guide](agent-setup/README.md) to the agent working on that machine. |
