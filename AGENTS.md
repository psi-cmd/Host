# Repository Agent Notes

Rules for every agent working in this repository.

## Layout

- `host/` is the Host kernel: the `host.*` API, flows, profiles, Host Link, and the built-in browser, CDP, GUI, OCR and Frida support. Keep capability-specific code out of it.
- `host-elevated/<name>/` holds one capability: `meta.json`, `create.mjs`, `doc.md`, its implementation and its tests. Helpers shared by several capabilities go in `host-elevated/shared/`. Capabilities reach the kernel through the factory arguments (`host`, `background`, `secrets`, `cacheDir`) and the public `#host/*` modules, not through kernel internals.
- `server.mjs` and `gateway/` are the OAuth and HTTP MCP gateway that mounts the sources in `gateway_mcp.json`. `shared/` holds the modules the gateway and Host both use, such as secrets loading and the local token.
- `scripts/deploy/` holds the setup scripts an operator runs.
- `skills/host/` is the manual agents read through `README_FIRST()` and `host.doc(topic)`. `docs/agent-setup/` is for an agent setting up or repairing a dependency, and the rest of `docs/` is for people working on the code.
- Follow [docs/architecture.md](docs/architecture.md) when placing new code.

## Interfaces

- Refactors keep public interfaces: the `host.*` API, `{ on }` profiles, capability factories, and the `meta.json` fields. Changing one is a separate design decision, not part of a refactor.
- Agent-facing docs (`skills/`, capability `doc.md`) state contracts and behavior an agent acts on. How something is implemented (protocols, libraries, internal state, why a design was chosen) goes in `docs/` or the capability's own `DEVELOPMENT.md`.
- When a behavior changes, update the doc that states it. Each rule is stated once: the manual (`skills/host/README.md`) covers the basics, and the topic docs carry the details.

## Data and secrets

- Never write credentials or browser session material to tracked files. Local secrets belong in the ignored `secrets.env`.
- Deployment files (`secrets.env`, `gateway_mcp.json`, `host_mcp.json`, `data/`, `.cache/`) are ignored. Start from the `*.example.*` files.
- Runtime and derived capability data goes under the ignored `.cache/host-elevated/<name>/` (the factory's `cacheDir`), never next to tracked source.

## Working tree

- Put disposable probes, captures and one-off investigation output under `.scratch/`, never in the repository root, and remove them before finishing.
- Do not keep obsolete implementations in the tree as "legacy" code, and do not commit chat exports, editor histories or backup copies.
- Run `npm test` before committing. Tests that need a local resource (WSL, a browser profile, an external server) skip when it is absent; do not make a test depend on a particular operator's deployment files.
- Before finishing, check `git status --short` and leave only intentional source, test, documentation and configuration changes.
