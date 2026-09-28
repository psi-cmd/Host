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
| Root | `*.mjs` at the top level | Process wiring (`server.mjs`), configuration, helpers shared by several layers (`load-secrets.mjs`, `mcp-config-common.mjs`) | root, `gateway/`, `host/` |
| Gateway | `gateway/` | Network edge: HTTP, OAuth, IP bans, access logs, MCP mounts, the page write bridge, article tools | root, `gateway/` |
| Host kernel | `host/` | The Host console substrate: execution profiles, files, flow namespaces, mail/task, capability loading, observation | root, `host/` |
| Capabilities | `host-elevated/<name>/` | One capability per directory: its factory, runtime, doc and tests | root, `host/`, its own directory, `host-elevated/shared/` |
| Shared capability helpers | `host-elevated/shared/` | Helpers used by two or more capabilities | root, `host/`, `host-elevated/shared/` |
| Tools | `scripts/` | Operator and developer commands | anything |

Tests may import across layers. Capabilities never import each other; move
the shared part to `host-elevated/shared/` instead.

## Where new code goes

- A new way to run commands or reach a machine → a Host profile transport in
  `host/` (see "Host kernel" below).
- A feature for one website, application or domain (ChatGPT, YouTube,
  REAPER, a browser workflow) → a capability in `host-elevated/<name>/`.
- Something two capabilities need → `host-elevated/shared/`.
- Something the Host kernel and the gateway both need → a root module.
- Probes, dumps and experiments → `.scratch/` (ignored), never in the tree.

## Host kernel

The kernel should own only five things: execution through profiles, file
access, flow namespaces and messaging (mail, tasks), capability loading, and
observation (images, audio, media handles). Every other feature is a
capability with the same contract (`create`, `skill()`, tests beside it), so
the Host manual stays small and each capability documents itself.

Every profile, whatever its transport (local shell, WSL, HostLink, SSH helper,
interactive executor), should implement one interface — `run`, `open`,
`readBytes`, `writeBytes` and a declared capability list — so the runtime
dispatches on capabilities instead of on profile kinds.

## Conventions

- **Errors.** Throw errors that carry a stable `code`, keep the original as
  `cause`, and never rebuild an error from its message alone. The target model
  is described in `docs/design/error-model.md`.
- **State.** Do not add `globalThis` / `Symbol.for` slots. State that must
  outlive one capability instance belongs to an explicit process-level service
  passed to the capability.
- **Persistence.** Write files with `host/atomic-file.mjs`. Durable documents
  carry a `version`; append-only logs are JSONL and may rotate. Runtime data
  lives under ignored `.cache/`, never beside tracked source.
- **Tests.** Test behavior through injected seams (fake transports, temp
  directories). Never assert on a module's source text.
- **Size.** Keep modules under 800 lines; split by responsibility, not by
  moving blocks with long parameter lists.
- **Naming.** "Elevated" means a Host capability. Administrator privilege is
  called "admin" (for example `windows-pwsh-admin`).

## Known structural debt

These deviate from the target above. Do not copy them; shrink them.

1. Domain features inside the kernel: `host/browser.mjs`, `host/turnstile.mjs`,
   `host/gui.mjs` (+ `gui-worker/`), `host/frida.mjs`, `host/cdp.mjs`,
   `host/desktop.mjs` should become capabilities.
2. Profiles are dispatched by kind in `host/runtime.mjs` (separate shell and
   direct sessions, fileOps routing) instead of through one interface.
3. Capability error classes (`ChatGPTCapabilityError`, `PluginAdapterError`,
   `HostGuiTargetError`) do not yet extend `HostError` (`host/errors.mjs`).
4. Process-global slots in `host/runtime.mjs` and the ChatGPT capability
   (`wake-state.mjs` and others).
5. About eight independent JSON/JSONL stores, each with its own versioning.
6. Two MCP aggregation layers: the gateway mounts `local_mcp.json`, and Host
   mounts `host_mcp.json`, which includes the gateway itself.
7. Tests that read module source text (ChatGPT, YouTube and Bilibili
   definitions).
8. `windows-elevated-pwsh.mjs` uses "elevated" for administrator privilege.

## Review

Implementers implement; they are not blocked by structural checks. A reviewer
periodically reviews code that has settled, not code still being built:

- **Stable vs developing.** A file changed in the last 7 days counts as
  developing; everything else is stable. `scripts/stability.json` overrides
  this per path (an area under active development can be pinned to
  developing; the reviewer moves it back after review).
- **Report.** `npm run repo:review` compares the code with the last recorded
  review and lists new findings in stable code, findings resolved since then,
  and churn in developing code (shown, not judged). It checks layer imports
  (capabilities may use only the public Host modules: `atomic-file`,
  `shell-quote`, `flow-id`), process-global slots, Symbol keys shared across
  layers, lossy error rewraps, source-text tests and module size (as a line
  count, so growth shows up).
- **Exceptions.** A line opts out with
  `// structure-allow: <rule> — <reason>`; a cohesive module (for example a
  protocol decoder) opts out of the size rule the same way within its first
  20 lines. The reason is the part a later reviewer reads.
- **Recording.** After reviewing, `npm run repo:review -- --record` stores the
  state in `scripts/structure-baseline.json` and the report in
  `docs/reviews/<date>-structure.md`; commit both through the normal task
  flow. Findings the reviewer wants fixed become ordinary tasks.
- `--strict` exits non-zero on new findings in stable code, for use in
  automation if that is ever wanted.
