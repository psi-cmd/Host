GitNexus is a Host-native elevated adapter over the locally installed peer CLIs. It intentionally adds repository identity, readiness, routing, and hook lifecycle semantics rather than exposing a raw CLI/MCP-shaped surface. Windows paths (including /mnt/<drive>/... repositories) use the Windows GitNexus via windows-bash; native WSL paths use the WSL GitNexus via wsl-ubuntu.

The preferred entry point is `repo = await gitnexus.repo(path)`. Binding runs `git rev-parse --show-toplevel`, canonicalizes a subdirectory to its Git repository root, and fixes both the repository root and execution profile on the returned object. Use `repo.analyze()`, `repo.query()`, `repo.context()`, `repo.impact()`, `repo.trace()`, `repo.cypher()`, `repo.detectChanges()`, `repo.check()`, and `repo.status()`. Bound graph methods reject `repo` or `cwd` overrides; bind another object to work on another repository. This makes repository identity an object invariant rather than a repeated per-call option.

Top-level graph methods remain only as an explicit-target compatibility surface: they require `repo` or `cwd` and no longer fall back to `/home/psi-cmd/projects`. `status()` likewise requires an explicit path. This removes the previous failure mode where one omitted option silently redirected a query into the default WSL working directory.

When an agent decides to use GitNexus for a repository, bind it and call `repo.analyze(opts?)` first. The underlying analyze operation is an index-readiness operation rather than a synchronous wrapper around `gitnexus analyze`:

- If no index metadata exists, it reports `status: "rebuilding"`, installs/repairs the repo's detached post-commit auto-index hook, and starts the build in a detached persistent worker.
- If a Host-managed refresh worker is already active, it reports `rebuilding` without probing the busy DB. A repeated readiness check does not queue redundant work; an explicit configuration-changing request may queue a follow-up refresh.
- For an existing index it first uses a cheap conservative fast path: current HEAD, clean worktree, matching GitNexus CLI version, and complete metadata. Only uncertain cases fall back to bounded `gitnexus status --json`.
- A stale/unknown index starts or queues a detached refresh and returns `rebuilding`; the long-running analyzer never occupies the normal Host apply window.
- PDG and embeddings are readiness defaults. Omitted options mean `pdg:true` and uncapped embeddings (`--embeddings 0`), because the bare GitNexus embeddings flag has a 50,000-node safety cap that would otherwise leave large repositories permanently below the requested readiness level. Pass `pdg:false` and/or `embeddings:false` to opt out; explicit `embeddings:true` preserves GitNexus's ordinary capped flag semantics.
- Repeating the default requirements does not force a refresh when metadata already records PDG and embeddings. `force`, unsatisfied PDG/embeddings, dropEmbeddings, skills, branch, and name changes do request one.

By default readiness builds use `--index-only`, so merely deciding to use GitNexus does not rewrite AGENTS.md, CLAUDE.md, or skills. Pass `skills:true` (or explicitly `indexOnly:false`) when normal GitNexus context-file generation is wanted.

The detached helper is single-worker per repository. Repeated commits or explicit refresh requests collapse into a pending request; after the current analyze finishes, the worker consumes the newest pending request. Post-commit refreshes use `--index-only` and preserve the index's PDG/embedding mode when metadata records those features; an embedding-enabled index is refreshed with `--embeddings 0` so large repositories do not fall back under the 50,000-node cap.

installHook(path) is also exposed directly. It updates the detached helper in place and preserves an existing shell post-commit hook; if that hook ends in `exit 0`, the GitNexus block is inserted before the exit. A non-shell post-commit hook is reported as `conflict` rather than overwritten.

The normal synchronous graph methods retain the 20-second command timeout so their result fits inside the surrounding ~25-second Host apply budget. analyze() uses shorter bounded probes only for readiness checks and hook setup; actual indexing runs detached.

skill() is the discovery surface: with no name it returns {workflow, skills}. workflow requires choosing the repository execution world before cloning: Windows destinations use windows-bash with C:/... paths; native WSL destinations use wsl-ubuntu with /home/... paths. Do not place a Windows path inside a WSL clone command or vice versa. Existing /mnt/<drive>/... paths are accepted as WSL spellings of Windows-hosted repos.

Preferred surface: `repo(path) -> {repository, profile, analyze, installHook, query, context, impact, trace, cypher, detectChanges, check, status}`. Global helpers remain `list()`, `skill()`, and the explicit-target compatibility forms `installHook(path)`, `analyze(path,opts?)`, and graph methods with an explicit `repo`/`cwd`.
