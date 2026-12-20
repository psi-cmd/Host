# Architecture

Start here when changing Host. For an HTTP tool call, the client reaches
`server.mjs`, the [gateway](gateway.md) checks the mount and forwards the call
to its MCP server. For the default `host` mount that server is `host/mcp.mjs`.
The [Host console](host-console.md) runs the edit in a flow and can reach
local profiles, [HostLink targets](host-link.md) and elevated capabilities.
A direct stdio client starts at `host/mcp.mjs` and skips the gateway.

For implementation details, see the [error model](design/error-model.md),
[HostLink wire protocol](design/host-link-2.md) and
[single-port design decision](design/single-port.md).

## Layers

| Layer | Directory | Purpose | May import |
|---|---|---|---|
| Root | `server.mjs` | Process wiring: starts the gateway and Host | `shared/`, `gateway/`, `host/` |
| Shared | `shared/` | Helpers used by more than one layer: deployment paths (`operator-root.mjs`), secrets (`load-secrets.mjs`), MCP config checks (`mcp-config-common.mjs`), the public origin and the product brand | `shared/` |
| Gateway | `gateway/` | Network edge: HTTP, OAuth, trusted proxies, access logs, MCP mounts | `shared/`, `gateway/` |
| Host kernel | `host/` | The Host console substrate: execution profiles, files, flow namespaces, mail/task, capability loading, observation | `shared/`, `host/` |
| Capabilities | `host-elevated/<name>/` | One capability per directory: its factory, runtime, doc and tests | `shared/`, `host/`, its own directory, `host-elevated/shared/` |
| Shared capability helpers | `host-elevated/shared/` | Helpers used by two or more capabilities | `shared/`, `host/`, `host-elevated/shared/` |
| Deployment tools | `scripts/deploy/` | Build OCR, install Camoufox, configure remote Hosts and export browser credentials | anything |
| Vendored stand-ins | `vendor/<package>/` | Local replacements for a third-party dependency, installed through `overrides` in `package.json`; each says why it exists and when it can be removed | Node built-ins only |

Tests may import across layers. Capabilities never import each other; move
the shared part to `host-elevated/shared/` instead.

Capabilities reach Host modules through the `package.json` import aliases
`#host/<module>.mjs` and `#load-secrets`, never through `../../host/` paths,
so a capability directory does not depend on where it sits relative to the
Host source. A deployment that keeps capabilities in its own package maps the
same aliases in its own `package.json`.

## Package root and operator root

The package root is this checkout: `host/`, `gateway/`, `skills/` and the
rest of the source. The operator root holds one deployment's own files:
`secrets.env`, `gateway_mcp.json`, `host_mcp.json`, `data/`, `.cache/` and the
default capability directory `host-elevated/`. It is the package root unless
`HOST_HOME` names another directory (`shared/operator-root.mjs`). Code that reads or
writes deployment files resolves them through `operatorPath()` or
`hostCachePath()`, never relative to its own module.

`HOST_ELEVATED_DIR` is the primary capability directory (where `register()`
writes). `HOST_ELEVATED_PATH` adds read-only directories, separated by the
platform path delimiter, searched after it; the first directory holding a
name wins.

## Where new code goes

- A new way to run commands or reach a machine → a profile driver in
  `host/profiles/` (see "Host kernel" below).
- A feature for one website, application or domain (ChatGPT, YouTube,
  REAPER, a browser workflow) → a capability in `host-elevated/<name>/`.
- Something two capabilities need → `host-elevated/shared/`.
- Something the Host kernel and the gateway both need → a module in `shared/`.
- Probes, dumps and experiments → `.scratch/` (ignored), never in the tree.

## Host kernel

The kernel owns execution through profiles, file access, flow namespaces and
messaging (mail, tasks), capability loading, observation, and the general
capabilities whose interfaces are part of the Host API: CDP, the Camoufox
browser, GUI/desktop automation and Frida.
Domain-specific features (one website, application or workflow) are elevated
capabilities.

[Host documentation](../host/docs.mjs) renders the startup manual and topic
files from the same process-local snapshot of built-in profiles and component
files. Use `{{host_profiles}}` for the list, `{{host_doc_index}}` for the
topic index and non-nested blocks such as `{{#host_shell}}…{{/host_shell}}`
for examples using `{{host_shell}}`.
Restart Host after changing installed components. These checks do not launch
workers or load native bindings. The elevated catalog caches checks for
required dependencies by installation and declaration. Live profiles stay
out of the manual hash. Use the runtime lists for current connections and
capability requirements.

The [profile registry](../host/profiles/registry.mjs) resolves a profile name
in the following order.

1. Flow-local adapters in `adapter.mjs`, including adapters created by `ssh.mjs`.
2. Connected HostLink profiles in `host-link.mjs`.
3. Remote Host profiles in `remote.mjs`.
4. Built-in Windows and WSL shells and native Bash on Linux and macOS in `local.mjs`.

Drivers declare capabilities and implement the operations they support.
The runtime binds a target with `bind` and dispatches commands, consoles and
file access through the driver. A missing capability produces
`PROFILE_CAPABILITY_MISSING`. Add a driver or adapter for a new transport
and keep transport-specific decisions out of the runtime.

### Automation and capability loading

`host/automation/` contains the browser, CDP, GUI and desktop implementations.
The [GUI worker](agent-setup/gui.md) runs in a separate Bun process and keeps its
own dependencies under `host/automation/gui-worker/`. The CDP profile adapter
in `host/profiles/cdp.mjs` uses the CDP transport from this directory.

`host/elevated/` discovers capabilities, checks requirements, resolves factory
imports and runs startup hooks. Each capability owns its implementation,
metadata, manual and tests in `host-elevated/<name>/`.

### Apply and attach

`host/apply/` owns the deadline context, deferred effects, tracing and apply
history. `host/runtime.mjs` coordinates these operations for each edit.

`host/attach/` owns the local attach server and its REPL sessions. The
operator starts the client through `host/attach.mjs` or `npm run host:attach`.

## Conventions

- **Errors.** Throw errors that carry a stable `code`, keep the original as
  `cause`, and never rebuild an error from its message alone. See the
  [structured error model](design/error-model.md).
- **State.** State that must outlive one capability instance (or a capability
  reload) is registered in `processServices` (`host/services.mjs`) under an
  explicit key. `services.mjs` holds the only process-global anchor.
- **Interfaces.** Public interfaces (the `host.*` API, the `{ on }` profile
  surface, capability factories and their `skill()`) are designed on purpose.
  Refactors keep them; changing an interface is a separate design decision.
- **Persistence.** Durable state goes through `host/store.mjs`, which has two
  shapes. A document (`openDocument`) is one JSON object with a `version`,
  written atomically with an optional file mode; its `migrate` hook upgrades
  older files when they are read, and the upgrade reaches disk on the next
  write. A log (`openLog`) is append-only JSONL that may rotate into
  timestamped archives; its reads cover the archives too. Stores assume a
  single writing process per file (no cross-process locks). Other files, such
  as one-off diagnostics, are written with `host/atomic-file.mjs`. Runtime
  data lives under ignored `.cache/`, never beside tracked source.
- **Tests.** Test behavior through injected seams (fake transports, temp
  directories). Never assert on a module's source text. A module's tests sit
  beside it (`foo.test.mjs` next to `foo.mjs`); a capability keeps its tests in
  its own directory. Tests that start the whole server go in `e2e/`. Helpers
  shared by tests of several layers (the machine-requirement skips, fake CDP
  and stdio MCP servers) are in `host/testing/`; capabilities import them as
  `#host/testing/...`.
- **Size.** Keep modules under 800 lines; split by responsibility, not by
  moving blocks with long parameter lists.
- **Naming.** "Elevated" means a Host capability. Administrator privilege is
  called "admin" (for example `windows-pwsh-admin`).
