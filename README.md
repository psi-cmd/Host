# ChatGPT Tools App

MCP gateway and Host console for exposing machine-local capabilities to ChatGPT and coding agents. Stable transport and runtime code is separated from project-owned elevated capabilities and operator configuration.

## Architecture

```text
ChatGPT / MCP client
        |
        v
server.mjs -- OAuth + HTTP MCP transport
        |
        +-- gateway/        builtin tools, MCP mounts (gateway_mcp.json), page bridge
        +-- host/           isolated JavaScript Host console (stdio MCP)
        +-- host-elevated/  tracked project capabilities loaded by Host
```

The repository root is intentionally limited to entrypoints, operator configuration, package metadata, and top-level documentation:

- `server.mjs` — HTTP server startup, shutdown, OAuth routes, and MCP transport.
- `config.mjs` — environment-backed gateway constants and scope helpers.
- `load-secrets.mjs` — shared `secrets.env` loader.
- `gateway_mcp.json` — loopback HTTP/stdio MCP mounts exposed by scope.
- `host_mcp.json` — optional MCP servers mounted inside `host.ns.mcp`.
- `gateway/` — gateway assembly, OAuth, logging, and the page write bridge.
- `host/` — Host MCP runtime, files, consoles, browser/CDP, observations, and tests.
- `host-elevated/` — capability-owned implementation, tests, documentation, and resources.
- `scripts/` — operator scripts and standalone prototypes.
- `test/` — gateway and configuration integration tests.
- `skills/` — tracked manuals served through `README_FIRST`.
- `docs/` — detailed operator and protocol documentation.
- `data/` — runtime logs and OAuth state; not a source-code home.

## Quick start

```powershell
npm install
Copy-Item secrets.env.example secrets.env
npm start
```

`npm run browser:camoufox` downloads the Camoufox browser used by `host.browser`, `doi-article` and `scholar-lab`.

The development endpoint is `http://localhost:8787/mcp`. OAuth is enabled by default. For local unauthenticated debugging only:

```powershell
$env:MCP_REQUIRE_AUTH = "false"
npm start
```

The server loads `secrets.env` itself and listens on port `10820` by default. On this machine the deployment runs as the OpsLatch service `chatgpt-tools-app` (`opslatch restart chatgpt-tools-app`), which starts it with `node --run start`.

Repository workflow for agents and humans (trunk, task branches, worktrees, handoff): [docs/repo-workflow.md](docs/repo-workflow.md). Code layout and conventions: [docs/architecture.md](docs/architecture.md).

Run the test suite with:

```text
npm test
```

## MCP surfaces

The gateway has no builtin tools: every scope comes from a `gateway_mcp.json` mount, and shell and file work goes through the `host` scope. A client chooses exposed tools with the endpoint query, for example:

```text
/mcp?scope=host
/mcp?scope=host,figma
```

`tools/list` exposure and `tools/call` authorization are both scope-aware. ChatGPT bearer tokens terminate at this gateway; southbound MCP credentials are configured separately.

For local coding agents, the app also exposes a loopback northbound MCP listener at `http://127.0.0.1:8790/mcp?scope=<scope>` by default. The `scope` query is mandatory: `/mcp` without it is rejected rather than exposing an aggregate catalog. Multiple scopes remain possible only when explicitly requested, for example `?scope=host,figma`. This listener uses the same in-process gateway and `sessionsByScope` registry as the public ChatGPT-facing MCP, so `?scope=host` reaches the same Host upstream instead of starting another Host instance. Configure it with `MCP_LOOPBACK_ENABLED`, `MCP_LOOPBACK_HOST`, and `MCP_LOOPBACK_PORT`.

The Host console is a stdio MCP mounted by the sample `gateway_mcp.json`. Call `README_FIRST`, then use `host_apply`; the served manual is [skills/host-console.md](skills/host-console.md).

## Documentation

- [Gateway and its MCP mounts](docs/gateway.md)
- [Host console](docs/host-console.md)
- [Local page bridge](docs/page-bridge.md)
- [Operations, OAuth, state, and environment](docs/operations.md)
- [Testing on a clean machine with Windows Sandbox](docs/sandbox-testing.md)
- [Historical protocols](docs/legacy/)

## Repository rules

Disposable probes and captures belong under ignored `.scratch/` and must not be committed; a helper worth reusing becomes a tracked tool under `scripts/`. Runtime capability data belongs under ignored `.cache/host-elevated/`; credentials remain in ignored `secrets.env`. Retained historical material belongs under `docs/legacy/` and must be marked non-current.
