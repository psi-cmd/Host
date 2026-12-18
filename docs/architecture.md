# Architecture

This file describes where code belongs and which conventions new code must
follow. Agents tend to copy the nearest existing pattern; this document and
the periodic structure review (`npm run repo:review`) exist so that the
pattern copied is the intended one.
When the code and this document disagree, the "Known structural debt" section
says which one is wrong.

## Layers

| Layer | Directory | Purpose | May import |
|---|---|---|---|
| Root | `server.mjs` | Process wiring: starts the gateway and Host | `shared/`, `gateway/`, `host/` |
| Shared | `shared/` | Helpers used by more than one layer: deployment paths (`operator-root.mjs`), secrets (`load-secrets.mjs`), MCP config checks (`mcp-config-common.mjs`), the public origin and the product brand | `shared/` |
| Gateway | `gateway/` | Network edge: HTTP, OAuth, trusted proxies, access logs, MCP mounts | `shared/`, `gateway/` |
| Host kernel | `host/` | The Host console substrate: execution profiles, files, flow namespaces, mail/task, capability loading, observation | `shared/`, `host/` |
| Capabilities | `host-elevated/<name>/` | One capability per directory: its factory, runtime, doc and tests | `shared/`, `host/`, its own directory, `host-elevated/shared/` |
| Shared capability helpers | `host-elevated/shared/` | Helpers used by two or more capabilities | `shared/`, `host/`, `host-elevated/shared/` |
| Tools | `scripts/` | Operator and developer commands | anything |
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
browser (with its Turnstile helper), GUI/desktop automation and Frida.
Domain-specific features (one website, application or workflow) are elevated
capabilities.

Every profile, whatever its transport, resolves to a driver in
`host/profiles/` (`registry.mjs` documents the shape): `local.mjs` for the
built-in Windows and WSL shells, `adapter.mjs` for adapter profiles
registered by a flow (including the SSH helpers in `ssh.mjs`), and
`hostlink.mjs` for connected HostLink machines and interactive worlds. A
driver declares its capabilities and provides `bind`, `run`, `open` and
`files`; `runtime.mjs` dispatches only on those declarations, and a missing
capability is a `PROFILE_CAPABILITY_MISSING` error. A new transport is a new
driver (or an adapter), not a branch in the runtime.

## Conventions

- **Errors.** Throw errors that carry a stable `code`, keep the original as
  `cause`, and never rebuild an error from its message alone. The target model
  is described in `docs/design/error-model.md`.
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

## Known structural debt

A reviewer's view recorded on 2026-09-28. It explains why some code does not
match the target above, so new code need not imitate it. It is not a work
list: do not change code because it appears here, and re-examine each item
rather than trust it — a later reviewer may well conclude it is fine.

1. Two MCP aggregation layers: the gateway mounts `gateway_mcp.json`, and Host
   mounts `host_mcp.json`, which includes the gateway itself.
2. Tests that read module source text (ChatGPT, YouTube and Bilibili
   definitions).
3. `windows-elevated-pwsh.mjs` uses "elevated" for administrator privilege.

## Review

Implementers implement; structural review is a separate, periodic activity
for code that has settled. `npm run repo:review` only produces **signals**:

- A signal is a possible criterion for a reviewer to weigh, never an
  instruction. Neither implementers nor reviewers change code merely because
  something is listed; a change needs the reviewer's own judgment, and then it
  becomes an ordinary task.
- Nothing in the code can silence a signal. Earlier decisions (including
  earlier refactors) may stop fitting, so each review re-judges what it sees
  instead of inheriting exemptions. The reasoning of a review lives in its
  dated record under `docs/reviews/`, which ages visibly.
- **Stable vs developing.** A file changed in the last 7 days counts as
  developing; everything else is stable. `scripts/stability.json` overrides
  this per path. The report lists changes in stable code since the last
  recorded review, what disappeared since then, and churn in developing code.
- It looks at layer imports (capabilities importing Host modules other than
  `atomic-file`, `cache-paths`, `errors`, `flow-activity`, `flow-id`, `services`,
  `shell-quote`, `store`), process-global slots, Symbol keys
  shared across layers, errors rebuilt from messages, tests reading source
  text, and module size in lines.
- `npm run repo:review -- --record` stores the state in
  `scripts/structure-baseline.json` and the report in
  `docs/reviews/<date>-structure.md`; commit both through the normal task flow.
