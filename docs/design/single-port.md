# One gateway port, local trust by file permission

Design decision implemented on 2026-12-19. The three listeners below describe
the previous deployment. For current ports and credentials, follow
[Operations](../operations.md#local-token).

## Previous deployment

A deployment opens three TCP ports:

| Port | Listener | Authentication | Used by |
|---|---|---|---|
| 10820 | gateway (`server.mjs`) | OAuth or client token | remote MCP clients, `/host-link` forward |
| 8790 | loopback MCP (`gateway/loopback-mcp.mjs`) | none, bound to 127.0.0.1 | local agents (Codex `host_local`) |
| 8792 | HostLink sidecar in the Host child | none for direct local connections | gateway forward, Blender, Houdini, `npm run host:approve`, Host's console proxy (`/__host-link/open`) |

Two of them trust a caller because of where the connection comes from. That cannot be decided on one port: a tunnel or reverse proxy on the same machine (cloudflared, nginx, Caddy) delivers internet requests from 127.0.0.1, and telling them apart by `X-Forwarded-For` depends on every proxy being configured to add it. The `/v1/gateway-mcp/reload` endpoint was exposed this way. Address trust also admits every other user of a shared machine.

## Decision

The gateway keeps one listener. Nothing is trusted for its address. A local client is trusted because it can read a file that only the account running Host can read.

### Local token

- On start the gateway ensures `data/local-token` in the operator root: one line, `hostlocal_` and 43 base64url characters. It is created with mode 0600 in a 0700 directory on POSIX. On Windows it inherits the user-profile ACL; the gateway warns when the operator root is not under the account's profile directory, because the ACL is then not guaranteed.
- The token does not expire and is not rotated on restart, so static client configuration keeps working. `npm run host:token -- local` prints it with configuration snippets; `npm run host:token -- local --rotate` replaces it.
- `authMiddleware` accepts it as a bearer token beside OAuth and `host_` client tokens. It grants every mounted scope; `?scope=` still selects the catalog. The gateway re-reads the file when its mtime changes, so a rotation applies without a restart.
- `MCP_REQUIRE_AUTH=false` stays as the loopback-only development switch; the startup guard already refuses it elsewhere.

### MCP clients

- The 8790 listener and `MCP_LOOPBACK_*` are removed. Local agents use `http://127.0.0.1:10820/mcp?scope=host` with `Authorization: Bearer <local token>`.
- The 2026-07-28 discovery shim in `loopback-mcp.mjs` moves into the gateway's MCP route, so clients that used it on 8790 keep working on 10820.

### HostLink

- The sidecar stays on 127.0.0.1 as the gateway's internal upstream and is no longer documented as an entry point.
- The "direct local connection needs nothing" rule from the pairing change is replaced: a hello that carries the local token (`localToken` in its params, or `Authorization` on the upgrade and bootstrap requests) needs no pairing or password. The sidecar reads the same file.
- Blender and Houdini connect through the gateway port with the token. Host passes the token file's path to the plugins it launches; a plugin started by hand reads `data/local-token` under the operator root.
- Pairing administration (`/__host-link/approve`, `pairing`, `forget`) moves under `/host-link/admin/` and requires the local token, so `npm run host:approve` talks to the gateway port too.
- Host's console proxy (`/__host-link/open`) is Host's own subprocess; it reads the token file and presents it, so no sidecar route trusts an address.
- The gateway gives the Host child `HOST_GATEWAY_URL` and `HOST_LOCAL_TOKEN_FILE`, because a stdio child does not inherit the gateway's environment.
- Later, if wanted: the sidecar can listen on a named pipe or Unix socket with an owner-only ACL instead of a TCP port.

## Implementation history

No compatibility period:

1. Gateway: local token file, bearer check, remove the 8790 listener, move the version shim.
2. HostLink: token-based local exemption, admin routes under `/host-link/admin/`, Blender and Houdini plugins, `approve.mjs`, console proxy.
3. Operator: replace `host_local` in Codex's config with the 10820 URL and the token; restart the service.
4. Docs: `security.md` states that local trust is the ability to read `data/local-token`; `gateway.md` and `operations.md` lose the loopback listener.

## Client constraints

- Codex reads a bearer token from an environment variable (`bearer_token_env_var`); other clients may need it written into their configuration.
- Some local clients may not be able to send headers at all. They would need a client token in the URL, which this proposal does not offer.
