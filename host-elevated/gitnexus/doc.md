GitNexus is a Host-native adapter for repository structural queries. It is one repository-reading mechanism among ordinary rg/read, tests, runtime observation, and other tools; it is not the default workflow for every coding task.

Use `skill()` for repository-level admission, not per-query optimization. GitNexus is a persistent analysis environment: provision it when a repository is expected to receive sustained structural work where the full graph/PDG/embedding substrate will be reused. Do not provision it merely to answer one local debugging question, locate one symbol, or make one tightly local edit. System maintenance, service/process diagnosis, environment configuration, package installation, machine/network work, and other non-repository tasks normally use the relevant system tools directly.

For a repository that exceeds LadybugDB's default 16 GiB logical database ceiling during checkpoint or FTS work, set `.gitnexus/auto-index-config.json` to `{"maxDbSizeBytes":68719476736}` (64 GiB). The Host-managed auto-index helper sets `GITNEXUS_LBUG_MAX_DB_SIZE` only for that repository; an explicit environment value wins. This does not change standalone CLI runs outside Host's index helper.

Canonical start:

```js
host.ns.repo ??= (await host.elevated.load('gitnexus')).repo(path)
const result = await host.ns.repo.query('structural question')
```

`repo.installHook()` installs both `post-commit` and `post-merge` in Git's effective hooks directory, including a configured `core.hooksPath`. Re-running it upgrades older commit-only installations and legacy dirname-based helper references without duplicating hooks. Successful merges, including fast-forwards, enqueue the same detached index refresh as direct commits. Existing shell hooks are preserved; incompatible hook interpreters are reported as conflicts.

Keep the bound repository facade on a stable top-level `host.ns` key across applies. The `??=` form above only loads GitNexus on first use of that flow; later applies reuse the same facade directly. If one flow works with multiple repositories, give each binding a distinct `host.ns` key rather than overwriting one binding with another.

`repo(path)` binds repository identity synchronously and returns an immediately usable facade. Do **not** await it in normal code; an old `await gitnexus.repo(path)` remains harmless because awaiting a plain object returns that object immediately. Canonicalization through `git rev-parse --show-toplevel` and `.gitnexus/` local-state governance are resolved lazily once by the first real repository operation, then cached by that facade. The path must be absolute, and it decides where GitNexus runs, so the Windows and WSL installs never handle each other's repositories: Windows paths (`C:/...`, and `/mnt/<drive>/...`, which is the same Windows folder) use windows-bash; POSIX paths (`/home/...`) use the default WSL distribution, and `\\wsl.localhost\<distro>\...` selects that distribution. A relative path or a bare repository name is rejected. Bound graph calls reject repo/cwd overrides; bind another object for another repository.

Await operations that actually perform I/O or computation (`repo.query/context/impact/trace/cypher/status/analyze/...`). Independent operations may be started together and collected with `Promise.all`; the synchronous `repo(path)` construction does not introduce a serialization point.

`repo.query(search, opts?)` is evidence-bearing by default: after semantic ranking, Host reads bounded source projections for the top located definitions and attaches them as `definitions[i].content`, with a compact `contentProjection` budget summary. This is intended to make one natural-language query sufficient for ordinary structural understanding instead of forcing an immediate sequence of manual file reads. Do not follow a successful structural query with `rg` merely as a precaution; use exact search afterward when you need exhaustive literal-occurrence/absence checking or when the returned evidence suggests a concrete missing token. Pass `{content:false}` when only locator metadata is wanted, or `{content:true}` / `{content:'full'}` for GitNexus upstream's unbounded/full-content response. The bounded default accepts optional `contentDefinitions`, `contentChars`, `contentCharsPerDefinition`, `contentContextLines`, and `contentLinesPerDefinition` overrides.

The main query surface is:

- `repo.query(search, opts?)` — semantic/code-concept search when the location or execution flow is not already known.
- `repo.context(symbol, opts?)` — callers, callees, containing/related structure around a known symbol.
- `repo.impact(target, opts?)` — upstream/downstream dependency or blast-radius questions.
- `repo.trace(from, to, opts?)` — multi-hop path between symbols.
- `repo.cypher(query, opts?)` — explicit graph queries when the graph relation itself is the task.
- `repo.detectChanges(opts?)` and `repo.check(opts?)` — explicit change/invariant analysis when useful; they are not mandatory edit/commit gates.

Windows analysis and automatic index refresh use DirectML for embeddings by default. Override with `embeddingDevice`. Native WSL uses automatic device selection. Allow extra time for the first analysis after installing or upgrading GitNexus.

`repo.analyze(opts?)`, `repo.installHook()`, `repo.status()`, and the equivalent explicit-target helpers are environment lifecycle APIs. The default `analyze()` intentionally provisions the full environment (PDG plus full embeddings and persistent freshness machinery); once GitNexus is admitted, agents should normally accept that complete substrate rather than choosing readiness features per query. The admission decision therefore belongs at repository/workspace scale. The Host adapter keeps `.gitnexus/` local through `.git/info/exclude`; explicit non-index-only analysis can still generate project files such as AGENTS.md/CLAUDE.md, which must be reviewed as ordinary project changes.

`repo.status()` reports the branch, indexed and current commits, incomplete index reasons, changed/added/deleted files, CLI compatibility, PDG and embedding availability, and index statistics. It returns `index.provenanceStatus: "not-checked"`. Use `repo.verifyStatus()` or `gitnexus.verifyStatus(path)` when you need exact analyzer provenance. This check may take longer.

`examples()` lists the workflow documents shipped by GitNexus upstream and `example(name)` reads one. These are references showing how GitNexus can be organized into a GitNexus-centric engineering workflow; their "always", "must", impact-before-every-edit, plan/work/lfg, and similar rules are examples, not Host policy. Read them only when the user asks for that workflow, when working on GitNexus itself, or when a particular example is useful.

Preferred surface: synchronous `repo(path) -> {requestedPath, repository, profile, localState, analyze, installHook, query, context, impact, trace, cypher, detectChanges, check, status, verifyStatus}`, plus `skill()`, `examples()`, and `example(name)`. `repository`/`localState` reflect the canonical resolved binding after the first repository operation; ordinary work does not need to inspect them before then. Global graph helpers remain explicit-target compatibility APIs and should not be used instead of the bound facade in normal agent code.

Graph-query timeouts: the default execution deadline is 60 seconds; pass `{ timeoutMs: 90000 }` (positive integer milliseconds) for a specific query. On Windows, queue time does not count toward the execution deadline. Host pauses its shorter apply deadline during the bounded call.
