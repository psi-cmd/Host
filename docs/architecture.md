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

A reviewer's view recorded on 2026-09-28. It explains why some code does not
match the target above, so new code need not imitate it. It is not a work
list: do not change code because it appears here, and re-examine each item
rather than trust it — a later reviewer may well conclude it is fine.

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
  `atomic-file`, `shell-quote`, `flow-id`), process-global slots, Symbol keys
  shared across layers, errors rebuilt from messages, tests reading source
  text, and module size in lines.
- `npm run repo:review -- --record` stores the state in
  `scripts/structure-baseline.json` and the report in
  `docs/reviews/<date>-structure.md`; commit both through the normal task flow.
