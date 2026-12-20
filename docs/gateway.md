# MCP Gateway

The gateway lets MCP clients use tools from several servers through one HTTP
endpoint. Each client chooses a set of tools by selecting **scopes** in the URL.

Host is the default MCP server in this distribution. You can add other servers
alongside it or [run the gateway without Host](#run-without-host).
Host can also run independently over stdio.

| What do you want to do? | Where to configure it |
| --- | --- |
| Give an MCP client direct access to another server's tools | `gateway_mcp.json` |
| Call another server from JavaScript inside `host_apply` | [`host_mcp.json`](../README.md#mcp-registration) |
| Serve a web app on the same port | [`httpForwards`](#http-and-websocket-forwarding) |

## Connect a client

Follow [Operations](operations.md#secrets-and-startup) to configure the service
and run `node --run start`. Connect a Streamable HTTP client to
`http://127.0.0.1:10820/mcp?scope=host` using the default port.

On the same machine, run `npm run host:token -- local` and use the result as
`Authorization: Bearer <token>`. The [local token](operations.md#local-token)
grants access to **all** mounts. For narrower access use a
[scoped client token](operations.md#client-tokens) or [OAuth](operations.md#oauth).
Remote clients use the public HTTPS origin.

Ask the client to list tools. With the default Host mount you should see
`README_FIRST` and `host_apply`.

## Add a second server

Suppose a notes server already listens at `http://127.0.0.1:9000/mcp` and offers
`search_notes` and `save_note`. To expose just the search tool, save the following
as `gateway_mcp.json` in the [operator root](architecture.md#package-root-and-operator-root).
If the file already exists, append the entry to its `sources` array.

```json
{
  "sources": [
    {
      "id": "notes-search",
      "scope": "notes",
      "upstream": { "url": "http://127.0.0.1:9000/mcp" },
      "export": { "allowTools": ["search_notes"] }
    }
  ]
}
```

The gateway reloads the file automatically. With a token that grants both scopes,
try listing tools at each URL.

| URL path | Tools the client sees |
| --- | --- |
| `/mcp?scope=host` | `README_FIRST`, `host_apply` |
| `/mcp?scope=notes` | `search_notes` |
| `/mcp?scope=host,notes` | All three tools |

The notes server is an **upstream**. The entry in `sources` is a **mount**.
It selects which of that server's tools to expose. Its **scope** is the name
clients use to select the mount and the permission required to call its tools.

## Scopes

A request can repeat `scope` or separate names with commas. If the URL and its
OAuth resource select no scopes, the gateway uses the token's scopes. With
neither, the client sees no tools. Selecting a scope cannot grant access to it.

**Keep public tool names unique within each selection.** If two mounts expose
`search`, clients can use them separately. To combine them, rename one with
`export.toolOverrides`. A duplicate makes `tools/list` fail for that selection
and prevents calls to the ambiguous name. Other names remain callable.

## Run without Host

Add `"builtinMounts": false` at the top level alongside `"sources"` in the notes
example. Start the same service. Only the notes mount remains, and the default
`/host-link` forward is absent. The gateway still provides the MCP endpoint and OAuth.

## Share one upstream across mounts

To offer a separate writing scope, append this object to the same `sources` array.

```json
{
  "id": "notes-writer",
  "scope": "notes.write",
  "shareUpstreamWith": "notes",
  "export": {
    "allowTools": ["save_note"],
    "toolOverrides": { "save_note": { "name": "save_draft" } }
  }
}
```

A call to `save_draft` through `/mcp?scope=notes.write` invokes `save_note` on
the same upstream session used by `notes`. Both mounts can see the effects of
changes to shared server state. Use separate upstreams for independent state.

`shareUpstreamWith` names the owning **scope**. The owner defines the connection,
credentials, timeout and restart policy. Omit `upstream` and `upstreamAuth` from
a sharing mount. If supplied, they must match the owner's settings.

A mount can attach `upstreamMeta` to forwarded calls as MCP `_meta`. The upstream
decides how to interpret it. [Host realms](#host-realms) use this feature.

## `gateway_mcp.json`

The [example file](../gateway_mcp.example.json) combines a Host realm with a
notes server. Set `MCP_GATEWAY_MCP_FILE` to use a different configuration path.

| Field | Meaning |
| --- | --- |
| `id`, `scope` | Each must be unique across mounts. |
| `upstream.url` | HTTP MCP endpoint on loopback. Start the server separately. |
| `upstream.command` | A stdio process the gateway starts. Supports `args`, `env` and `cwd`. |
| `upstreamAuth` | HTTP credentials of type `none`, `bearer` or `header`. Client bearer tokens stay out of upstream MCP calls. |
| `export.allowTools` | Upstream names to expose. Defaults to `["*"]`. |
| `export.toolOverrides` | Public names, titles, descriptions, annotations, argument names or schemas, keyed by upstream name. |
| `requestTimeoutMs` | Total time for an upstream tool call, from 1 to 2147483647 ms. The SDK default is 60000 ms. |

Use `${ENV_VAR}` to read values from the gateway environment. Keep secrets out
of tracked configuration files.

## Startup, reload and failures

- **Startup.** `/healthz` confirms the listener is running. Each upstream loads its
  catalog independently. Requests that need a pending catalog join that work.
- **Configuration changes.** The gateway watches for saves, creation and deletion.
  Editing exports reuses the catalog. Changing a connection or its credentials
  replaces that session. Reload probes only mounts without a catalog.
- **Invalid configuration.** A failed reload leaves the active configuration in
  place. On initial startup the gateway warns and skips invalid sources where
  possible. Invalid top-level configuration falls back to the built-in defaults.
- **Unavailable tools.** Listing requires all selected catalogs. A call waits only
  for catalogs that could contain the requested name. An explicit allowlist can
  rule out a failed server. A wildcard can require waiting to exclude a conflict.
- **Refresh.** A loaded catalog remains available during background refresh.
  A refresh timeout preserves the previous catalog and upstream session.
- **Tool timeout.** An operation may still complete. The gateway keeps the session
  and never retries the call automatically. A cancellation notification alone
  triggers no catalog work. Host sets a 900000 ms upstream deadline, separate
  from its JavaScript execution limit and the client's own deadline.
- **Shared sessions.** A health check probes each upstream once and reports tools
  per mount. Restarting any sharing mount restarts the owner's session once for
  the group. A replaced stdio process loses its in-memory state.

For supervised stdio processes, set `"ensure": { "restart": true }` on the owner.
Unexpected exits and SDK catalog timeouts before the first successful listing
trigger replacement. Add `disconnectHint` inside `ensure` to append recovery
advice to disconnect errors while preserving the MCP error code. Intentional
shutdown does not trigger a replacement.

## HTTP and WebSocket forwarding

Use the top-level `httpForwards` array to map URL prefixes to loopback HTTP services.
**Each forwarded service must handle its own authentication.** MCP OAuth covers the
MCP endpoint. Start and stop web apps separately.

Paths are preserved by default. With `stripPrefix: true`, a request for
`/app/api?q=1` under `/app` reaches `/api?q=1`. This also applies to WebSocket
upgrades. Response bodies, redirects and cookie paths stay unchanged.

The default Host integration forwards `/host-link` to a sidecar started by Host
on port 8792 (`HOST_LINK_HTTP_PORT`). Defining your own forward for that path
replaces the default. See [HostLink bootstrap endpoints](hostlink.md#bootstrap-endpoints).

<details>
<summary>Optional example — forward Pi Web from WSL, including its absolute asset paths</summary>

**To sign in, open `/login?next=/pi-web` on your gateway origin.**
Opening `/pi-web` while signed out can land you on the gateway health page
after login. If that happens, reopen the original `/pi-web` URL, including any
session query. The browser should already be signed in.

This optional setup runs Pi Web inside WSL and uses Windows localhost forwarding
to reach it at `http://127.0.0.1:30141`. Start Pi Web separately and configure
`PI_WEB_PASSWORD` before exposing it. Replace `example.org` with your public host.

```bash
PI_WEB_ALLOWED_HOSTS=example.org pi-web --no-open
```

For multiple proxy hostnames use a comma-separated list. Check that the paths
below are free on your origin, especially `/api` and `/login`. Pi Web 0.16.0
requests assets and APIs from the origin root even when opened at `/pi-web`.

Merge these forwarding rules
into `gateway_mcp.json`. Keep your existing sources and other forwards.

```json
{
  "sources": [],
  "httpForwards": [
    { "path": "/pi-web", "upstream": "http://127.0.0.1:30141", "stripPrefix": true },
    { "path": "/_next", "upstream": "http://127.0.0.1:30141" },
    { "path": "/api", "upstream": "http://127.0.0.1:30141" },
    { "path": "/login", "upstream": "http://127.0.0.1:30141" },
    { "path": "/icons", "upstream": "http://127.0.0.1:30141" },
    { "path": "/favicon.ico", "upstream": "http://127.0.0.1:30141" },
    { "path": "/provider-icons.svg", "upstream": "http://127.0.0.1:30141" },
    { "path": "/manifest.webmanifest", "upstream": "http://127.0.0.1:30141" },
    { "path": "/sw.js", "upstream": "http://127.0.0.1:30141" },
    { "path": "/offline.html", "upstream": "http://127.0.0.1:30141" }
  ]
}
```

The gateway strips `/pi-web` before Pi Web decides where to return after login.
For example, Pi Web sees `/pi-web?session=abc` as `/?session=abc`. To return
directly to that session, use `/login?next=%2Fpi-web%3Fsession%3Dabc`.
Links and PWA launches that target `/` still open the gateway health page.

</details>

## Host integration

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
      "README_FIRST": "skills/host/README.md",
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

## Implementation notes

`server.mjs` supplies the default Host mount from `host/gateway-mount.mjs`.
`gateway/mcp-endpoint.mjs` handles both 2025 stateless JSON requests and the
2026-07-28 per-request `_meta` protocol through the TypeScript SDK v2.
`gateway/tools-server.mjs` checks grants. `gateway/mcp/gateway.mjs` manages
connections, catalogs and routing. The gateway preserves upstream schemas,
annotations and `_meta` subject to mount overrides and adds scope and origin metadata.

The public `GET /assets/host-icon.png` serves the transparent 64×64 Host icon without MCP authentication. MCP server metadata uses its absolute same-origin HTTPS URL when `MCP_PUBLIC_ORIGIN` is HTTPS; plain HTTP, loopback discovery and direct stdio use the same PNG as an embedded data URI. The icon has no theme restriction. Clients decide whether and where to render it.
