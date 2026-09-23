GitNexus is a Host-native adapter for repository structural queries. It is one repository-reading mechanism among ordinary rg/read, tests, runtime observation, and other tools; it is not the default workflow for every coding task.

Use `skill()` for repository-level admission, not per-query optimization. GitNexus is a persistent analysis environment: provision it when a repository is expected to receive sustained structural work where the full graph/PDG/embedding substrate will be reused. Do not provision it merely to answer one local debugging question, locate one symbol, or make one tightly local edit. System maintenance, service/process diagnosis, environment configuration, package installation, machine/network work, and other non-repository tasks normally use the relevant system tools directly.

Canonical start:

```js
const repo = host.ns.repo ??= (await host.elevated.load('gitnexus')).repo(path)
const result = await repo.query('structural question')
```

Keep the bound repository facade on a stable top-level `host.ns` key across applies. The `??=` form above only loads GitNexus on first use of that flow; later applies reuse the same facade directly. If one flow works with multiple repositories, give each binding a distinct `host.ns` key rather than overwriting one binding with another.

`repo(path)` binds repository identity synchronously and returns an immediately usable facade. Do **not** await it in normal code; an old `await gitnexus.repo(path)` remains harmless because awaiting a plain object returns that object immediately. Canonicalization through `git rev-parse --show-toplevel` and `.gitnexus/` local-state governance are resolved lazily once by the first real repository operation, then cached by that facade. Windows-hosted paths use windows-bash; native WSL paths use wsl-ubuntu. Bound graph calls reject repo/cwd overrides; bind another object for another repository.

`host.elevated.load('gitnexus')` intentionally creates a fresh capability factory instance, but GitNexus backend clients are separately cached on the flow in `host.ns.gitnexusBackendClients`. Re-loading the capability while that worker is alive therefore does not normally restart or re-warm LadybugDB, but it is still unnecessary churn and loses the repo facade's already-resolved binding cache. Retaining the repo facade on `host.ns` is the preferred steady-state path. The backend worker itself may exit after its idle lifetime and is recreated transparently by the next real operation.

Await operations that actually perform I/O or computation (`repo.query/context/impact/trace/cypher/status/analyze/...`). Independent operations may be started together and collected with `Promise.all`; the synchronous `repo(path)` construction does not introduce a serialization point.

The main query surface is:

- `repo.query(search, opts?)` — semantic/code-concept search when the location or execution flow is not already known.
- `repo.context(symbol, opts?)` — callers, callees, containing/related structure around a known symbol.
- `repo.impact(target, opts?)` — upstream/downstream dependency or blast-radius questions.
- `repo.trace(from, to, opts?)` — multi-hop path between symbols.
- `repo.cypher(query, opts?)` — explicit graph queries when the graph relation itself is the task.
- `repo.detectChanges(opts?)` and `repo.check(opts?)` — explicit change/invariant analysis when useful; they are not mandatory edit/commit gates.

Host-managed analyze/auto-index runs keep upstream analyzer-provenance verification enabled, but provide a persistent analyzer-identity cache outside repositories. Analyze subprocesses also default `GITNEXUS_LBUG_BUFFER_POOL_SIZE` to 4 GiB so LadybugDB bulk COPY does not fall back to an undersized adaptive pool; an explicitly supplied environment value still wins. Windows-hosted repositories also default embedding generation to `--embedding-device dml` unless `embeddingDevice` is explicitly overridden; post-commit auto-index refreshes preserve the same Windows DML policy. Native WSL repositories leave embedding-device selection to upstream (`auto`, normally CUDA when available). On Windows the helper also sets `GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS=1`. The first proof after a GitNexus install/update can still be expensive; later fresh CLI analyze processes validate the cached receipt instead of cold-hashing the whole GitNexus build and dependency runtime on every commit. This optimization changes the cost of the proof, not its semantics.

`repo.analyze(opts?)`, `repo.installHook()`, `repo.status()`, and the equivalent explicit-target helpers are environment lifecycle APIs. The default `analyze()` intentionally provisions the full environment (PDG plus full embeddings and persistent freshness machinery); once GitNexus is admitted, agents should normally accept that complete substrate rather than choosing readiness features per query. The admission decision therefore belongs at repository/workspace scale. The Host adapter keeps `.gitnexus/` local through `.git/info/exclude`; explicit non-index-only analysis can still generate project files such as AGENTS.md/CLAUDE.md, which must be reviewed as ordinary project changes.

Graph-query calls use one flow-persistent GitNexus LocalBackend worker per execution world rather than launching a fresh CLI for every query. The worker keeps LadybugDB pools, semantic-embedding runtime/model state, the five-second tool-staleness cache, and repository resolution state warm across Host applies. Bound calls always pass the canonical repository path explicitly, so the global GitNexus registry is validated once when the worker starts and is only refreshed later on an explicit repository miss; unrelated registered repositories are not revalidated on every query. Idle workers exit after ten minutes and are recreated transparently on the next call.

`repo.status()` is the coding-oriented freshness surface. It preserves branch/index selection, indexed-vs-current commit, incomplete-index reasons, precise indexed-content drift (`changed`/`added`/`deleted`), current GitNexus CLI-version compatibility, PDG/embedding presence, and index stats, but deliberately does **not** recompute GitNexus's exact analyzer build/dependency-runtime provenance receipt. Its `index.provenanceStatus` is therefore `not-checked`. This keeps ordinary status suitable for agent control flow instead of making a repository freshness probe re-hash the GitNexus installation itself. `repo.verifyStatus()` (and `gitnexus.verifyStatus(path)`) is the explicit heavyweight escape hatch: it runs upstream `gitnexus status --json` when exact analyzer provenance is materially required, such as GitNexus self-development or provenance diagnostics.

`examples()` lists the workflow documents shipped by GitNexus upstream and `example(name)` reads one. These are references showing how GitNexus can be organized into a GitNexus-centric engineering workflow; their "always", "must", impact-before-every-edit, plan/work/lfg, and similar rules are examples, not Host policy. Read them only when the user asks for that workflow, when working on GitNexus itself, or when a particular example is useful.

Preferred surface: synchronous `repo(path) -> {requestedPath, repository, profile, localState, analyze, installHook, query, context, impact, trace, cypher, detectChanges, check, status, verifyStatus}`, plus `skill()`, `examples()`, and `example(name)`. `repository`/`localState` reflect the canonical resolved binding after the first repository operation; ordinary work does not need to inspect them before then. Global graph helpers remain explicit-target compatibility APIs and should not be used instead of the bound facade in normal agent code.
