import { readFileSync } from "node:fs";

const AUTO_INDEX_SOURCE = readFileSync(new URL("./gitnexus-auto-index.cjs", import.meta.url), "utf8");
const HOOK_MARKER = "# gitnexus-host-auto-index";
const LOCAL_STATE_MARKER = "# gitnexus-host-local-state";
const LOCAL_STATE_PATTERN = "/.gitnexus/";

export default async ({ host }) => {
  const WSL = "wsl-ubuntu";
  const WIN = "windows-bash";
  const DEFAULT_WSL_CWD = "/home/psi-cmd/projects";
  const DEFAULT_WIN_CWD = "C:/Users/me/projects";
  const isWindowsPath = (p) => /^[A-Za-z]:[\\/]/.test(String(p || "")) || /^\\\\/.test(String(p || ""));
  const isMntWindowsPath = (p) => /^\/mnt\/[A-Za-z](?:\/|$)/.test(String(p || ""));
  const mntToWindows = (p) => {
    const s = String(p || "");
    const m = s.match(/^\/mnt\/([A-Za-z])(?:\/(.*))?$/);
    return m ? (m[1].toUpperCase() + ":/" + (m[2] || "")) : s;
  };
  const runtimeForPath = (p) => {
    const s = String(p || "");
    if (isWindowsPath(s) || isMntWindowsPath(s)) return { on: WIN, cwd: isMntWindowsPath(s) ? mntToWindows(s) : s };
    return { on: WSL, cwd: s || DEFAULT_WSL_CWD };
  };
  const q = (v) => "'" + String(v).replace(/'/g, "'\"'\"'") + "'";
  const flag = (args, name, value) => {
    if (value === undefined || value === null || value === false) return;
    args.push(name);
    if (value !== true) args.push(String(value));
  };
  const exec = async (on, cwd, argv, execOptions = {}) => {
    const cmd = argv.map(q).join(" ");
    const r = await host.run({ on, cwd, timeoutMs: execOptions.timeoutMs ?? 20000, maxOutputChars: 100000 }, cmd);
    const out = (r.stdout || "").trim();
    const err = (r.stderr || "").trim();
    let data = out;
    if (out) { try { data = JSON.parse(out); } catch {} }
    if (r.status !== 0) {
      const e = new Error(r.error?.message || err || out || ("gitnexus exited " + r.status));
      e.status = r.status; e.stdout = out; e.stderr = err; e.on = on; e.cwd = cwd;
      throw e;
    }
    return data;
  };
  let repoMapPromise;
  const parseList = (text, on) => {
    const map = new Map();
    const lines = String(text || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s{2}([^\s].*?)\s*$/);
      if (!m || m[1].includes(":")) continue;
      const name = m[1].trim();
      let path = "";
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
        const pm = lines[j].match(/^\s+Path:\s*(.+?)\s*$/);
        if (pm) { path = pm[1].trim(); break; }
        if (/^\s{2}[^\s]/.test(lines[j])) break;
      }
      if (path) map.set(name, { name, path, on });
    }
    return map;
  };
  const repoMap = async () => {
    if (!repoMapPromise) repoMapPromise = (async () => {
      const [wsl, win] = await Promise.all([
        exec(WSL, DEFAULT_WSL_CWD, ["gitnexus", "list"]).catch(() => ""),
        exec(WIN, DEFAULT_WIN_CWD, ["gitnexus", "list"]).catch(() => ""),
      ]);
      const all = new Map();
      for (const rec of parseList(wsl, WSL).values()) all.set(rec.name, rec);
      for (const rec of parseList(win, WIN).values()) {
        const prev = all.get(rec.name);
        if (!prev || isWindowsPath(rec.path) || isMntWindowsPath(rec.path)) all.set(rec.name, rec);
      }
      return all;
    })();
    return repoMapPromise;
  };
  const runtimeFor = async (o = {}) => {
    if (o.cwd) return runtimeForPath(o.cwd);
    if (o.repo) {
      const repo = String(o.repo);
      if (isWindowsPath(repo) || isMntWindowsPath(repo) || repo.startsWith('/')) {
        return runtimeForPath(repo);
      }
      const rec = (await repoMap()).get(repo);
      if (rec) {
        const rt = runtimeForPath(rec.path);
        return { on: rt.on, cwd: rt.on === WIN ? (isMntWindowsPath(rec.path) ? mntToWindows(rec.path) : rec.path) : rec.path };
      }
    }
    return { on: WSL, cwd: DEFAULT_WSL_CWD };
  };
  const run = async (argv, o = {}) => {
    if (!o.cwd && !o.repo) {
      throw new Error("GitNexus repository is not bound; use gitnexus.repo(path) or pass an explicit repo/cwd");
    }
    const rt = await runtimeFor(o);
    return exec(rt.on, rt.cwd, argv);
  };
  const runShell = async (line) => {
    const r = await host.run({ on: WSL, cwd: DEFAULT_WSL_CWD, timeoutMs: 20000, maxOutputChars: 100000 }, line);
    const out = (r.stdout || "").trim(); const err = (r.stderr || "").trim();
    if (r.status !== 0) throw new Error(err || out || ("command exited " + r.status));
    return out;
  };
  const repoFlags = (args, o = {}) => {
    flag(args, "--repo", o.repo);
    flag(args, "--branch", o.branch);
  };
  const boundOptions = (repoRoot, o = {}) => {
    if (Object.hasOwn(o, "repo") || Object.hasOwn(o, "cwd")) {
      throw new Error("repo-bound GitNexus does not allow repo/cwd overrides; bind a different repository object instead");
    }
    return { ...o, cwd: repoRoot, repo: repoRoot };
  };
  const ensureLocalStateIgnored = async (repoRoot, rt = runtimeForPath(repoRoot)) => {
    let excludePath;
    try {
      excludePath = String(await exec(
        rt.on,
        repoRoot,
        ["git", "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
        { timeoutMs: 2500 },
      )).trim();
    } catch (error) {
      return { status: "unmanaged", reason: "exclude-path-unavailable", error: error instanceof Error ? error.message : String(error) };
    }
    let current = "";
    try { current = (await host.read({ on: rt.on }, excludePath)).text; } catch {}
    if (current.includes(LOCAL_STATE_MARKER) || current.split(/\r?\n/).includes(LOCAL_STATE_PATTERN)) {
      return { status: "present", path: ".gitnexus/", ignoredVia: excludePath };
    }
    const prefix = current && !current.endsWith("\n") ? "\n" : "";
    await host.write(
      { on: rt.on },
      excludePath,
      current + prefix + LOCAL_STATE_MARKER + "\n" + LOCAL_STATE_PATTERN + "\n",
    );
    return { status: "installed", path: ".gitnexus/", ignoredVia: excludePath };
  };

  let skillsRootPromise;
  const skillsRoot = async () => {
    if (!skillsRootPromise) {
      skillsRootPromise = (async () => {
        const launcher = await runShell("type -P -a gitnexus | grep -v '^/mnt/' | head -n 1");
        if (!launcher) throw new Error("native WSL gitnexus executable not found");
        const cli = await runShell("readlink -f " + q(launcher));
        const parts = cli.split("/");
        parts.splice(-3);
        return parts.join("/") + "/skills";
      })();
    }
    return skillsRootPromise;
  };
  const runNode = async (script, args = []) => {
    const root = await skillsRoot();
    const cmd = ["node", "-e", script, root, ...args].map(q).join(" ");
    const text = await runShell(cmd);
    return text ? JSON.parse(text) : null;
  };
  const manifestScript = 'const fs=require("fs"),path=require("path");const root=process.argv[1];const out=[];for(const ent of fs.readdirSync(root,{withFileTypes:true})){let file=null,name=null;if(ent.isFile()&&ent.name.endsWith(".md")){file=path.join(root,ent.name);name=ent.name.slice(0,-3);}else if(ent.isDirectory()){const p=path.join(root,ent.name,"SKILL.md");if(fs.existsSync(p)){file=p;name=ent.name;}}if(!file)continue;const text=fs.readFileSync(file,"utf8");const m=text.match(/^---\\s*\\n([\\s\\S]*?)\\n---/);let description="";if(m){const d=m[1].match(/^description:\\s*(.*)$/m);if(d)description=d[1].trim().replace(/^(["\\\'])|(["\\\'])$/g,"");}out.push({name,description,bytes:Buffer.byteLength(text)});}out.sort((a,b)=>a.name.localeCompare(b.name));process.stdout.write(JSON.stringify(out));';
  const readSkillScript = 'const fs=require("fs"),path=require("path");const root=process.argv[1],name=process.argv[2];const flat=path.join(root,name+".md"),nested=path.join(root,name,"SKILL.md");const file=fs.existsSync(nested)?nested:(fs.existsSync(flat)?flat:null);if(!file){process.stderr.write("unknown GitNexus skill: "+name);process.exit(2);}process.stdout.write(JSON.stringify({name,path:file,text:fs.readFileSync(file,"utf8")}));';

  const api = {
    list: async () => { const [windows, wsl] = await Promise.all([exec(WIN, DEFAULT_WIN_CWD, ["gitnexus", "list"]), exec(WSL, DEFAULT_WSL_CWD, ["gitnexus", "list"])]); return { windows, wsl }; },
    repo: async (path) => {
      const target = String(path || "").trim();
      if (!target) throw new Error("repo(path) requires a non-empty repository path");
      const initialRt = runtimeForPath(target);
      const repoRoot = String(await exec(
        initialRt.on,
        initialRt.cwd,
        ["git", "rev-parse", "--show-toplevel"],
        { timeoutMs: 2500 },
      )).trim();
      if (!repoRoot) throw new Error("GitNexus repository binding could not resolve a repository root");
      const rt = runtimeForPath(repoRoot);
      const localState = await ensureLocalStateIgnored(repoRoot, rt);
      const bind = (o = {}) => boundOptions(repoRoot, o);
      return Object.freeze({
        repository: repoRoot,
        profile: rt.on,
        localState: Object.freeze(localState),
        analyze: (o = {}) => api.analyze(repoRoot, o),
        installHook: () => api.installHook(repoRoot),
        query: (search, o = {}) => api.query(search, bind(o)),
        context: (name, o = {}) => api.context(name, bind(o)),
        impact: (target, o = {}) => api.impact(target, bind(o)),
        trace: (from, to, o = {}) => api.trace(from, to, bind(o)),
        cypher: (query, o = {}) => api.cypher(query, bind(o)),
        detectChanges: (o = {}) => api.detectChanges(bind(o)),
        check: (o = {}) => api.check(bind(o)),
        status: () => api.status(repoRoot),
      });
    },
    skill: async (name) => {
      if (name === undefined || name === null || name === "") {
        const skills = await runNode(manifestScript);
        return {
          workflow: {
            existingRepo: "Bind the repository first with repo = await gitnexus.repo(path), then call repo.analyze(). All graph operations on that object stay pinned to its canonical Git root and execution world.",
            newRepo: "Choose the repository execution world before cloning. For a Windows destination, clone with windows-bash to a Windows path; for native WSL, clone with wsl-ubuntu to a Linux path. Then bind with gitnexus.repo(path) and call repo.analyze().",
            examples: { windows: "const repo = await g.repo('C:/Users/me/projects/repo'); await repo.analyze(); await repo.query('entry flow');", wsl: "const repo = await g.repo('/home/me/projects/repo'); await repo.analyze(); await repo.query('entry flow');" },
            note: "repo(path) canonicalizes through git rev-parse --show-toplevel, freezes repository/profile identity, pins graph calls with both cwd and --repo, and locally excludes .gitnexus/ through .git/info/exclude. Bound methods reject repo/cwd overrides. Default index-only analysis keeps GitNexus runtime files local; if indexOnly:false or skills:true generates AGENTS.md/CLAUDE.md/skill context, review those project files and commit or revert them intentionally."
          },
          skills
        };
      }
      const key = String(name);
      if (!/^[A-Za-z0-9._-]+$/.test(key)) throw new Error("invalid skill name");
      return runNode(readSkillScript, [key]);
    },
    installHook: async (path) => {
      const target = String(path || "").trim();
      if (!target) throw new Error("installHook(path) requires a non-empty repository path");
      const rt = runtimeForPath(target);
      let repoRoot;
      let hooksDir;
      try {
        repoRoot = await exec(rt.on, rt.cwd, ["git", "rev-parse", "--show-toplevel"], { timeoutMs: 2500 });
        hooksDir = await exec(rt.on, rt.cwd, ["git", "rev-parse", "--path-format=absolute", "--git-path", "hooks"], { timeoutMs: 2500 });
      } catch (error) {
        return { status: "skipped", reason: "not-git-repository", error: error instanceof Error ? error.message : String(error) };
      }
      const joinPath = (base, name) => String(base).replace(/[\/]+$/, "") + "/" + name;
      const helperPath = joinPath(hooksDir, "gitnexus-auto-index.cjs");
      const postCommitPath = joinPath(hooksDir, "post-commit");
      const profile = { on: rt.on };
      let helperCurrent = null;
      try { helperCurrent = (await host.read(profile, helperPath)).text; } catch {}
      const helperUpdated = helperCurrent !== AUTO_INDEX_SOURCE;
      if (helperUpdated) await host.write(profile, helperPath, AUTO_INDEX_SOURCE);

      let current = "";
      try { current = (await host.read(profile, postCommitPath)).text; } catch {}
      let status = "present";
      if (!current.includes(HOOK_MARKER) && !current.includes("gitnexus-auto-index.cjs")) {
        const firstLine = current.split(/\r?\n/, 1)[0] || "";
        const shellCompatible = !current || /^#!.*(?:\bsh\b|\bbash\b)/.test(firstLine);
        if (!shellCompatible) {
          return { status: "conflict", reason: "existing-post-commit-is-not-shell", repoRoot, hooksDir, helperPath, helperUpdated };
        }
        const block = [
          HOOK_MARKER,
          'repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0',
          'node "$(dirname "$0")/gitnexus-auto-index.cjs" "$repo_root" "${0##*/}" >/dev/null 2>&1 || true',
          "",
        ].join("\n");
        if (!current) {
          await host.write(profile, postCommitPath, "#!/bin/sh\n" + block);
        } else if (/(?:^|\n)[ \t]*exit[ \t]+0[ \t]*(?:\n)?$/.test(current)) {
          const next = current.replace(/([ \t]*exit[ \t]+0[ \t]*(?:\n)?)$/, block + "$1");
          await host.write(profile, postCommitPath, next);
        } else {
          const prefix = current.endsWith("\n") ? "" : "\n";
          await host.write(profile, postCommitPath, current + prefix + block);
        }
        status = "installed";
      }
      try { await exec(rt.on, repoRoot, ["chmod", "+x", helperPath, postCommitPath], { timeoutMs: 2500 }); } catch {}
      return { status, repoRoot, hooksDir, helperPath, helperUpdated };
    },
    analyze: async (path, o = {}) => {
      const target = String(path || "").trim();
      if (!target) throw new Error("analyze(path) requires a non-empty repository path");
      const rt = runtimeForPath(target);
      const localState = await ensureLocalStateIgnored(rt.cwd, rt);
      const requestedPdg = o.pdg !== undefined ? Boolean(o.pdg) : true;
      const requestedEmbeddings = o.embeddings !== undefined ? o.embeddings : 0;
      const args = [];
      flag(args, "--force", !!o.force);
      if (requestedEmbeddings !== false) {
        args.push("--embeddings");
        if (requestedEmbeddings !== true) args.push(String(requestedEmbeddings));
      }
      flag(args, "--drop-embeddings", !!o.dropEmbeddings);
      flag(args, "--skills", !!o.skills);
      flag(args, "--skip-agents-md", !!o.skipAgentsMd);
      flag(args, "--pdg", requestedPdg);
      flag(args, "--default-branch", o.defaultBranch);
      flag(args, "--branch", o.branch);
      flag(args, "--no-stats", !!o.noStats);
      flag(args, "--self-commit", !!o.selfCommit);
      flag(args, "--skip-skills", !!o.skipSkills);
      const indexOnly = o.indexOnly !== undefined ? Boolean(o.indexOnly) : !o.skills;
      flag(args, "--index-only", indexOnly);
      flag(args, "--skip-git", !!o.skipGit);
      flag(args, "--name", o.name);
      flag(args, "--allow-duplicate-name", !!o.allowDuplicateName);
      flag(args, "--verbose", !!o.verbose);
      flag(args, "--max-file-size", o.maxFileSize);
      flag(args, "--worker-timeout", o.workerTimeout);
      flag(args, "--workers", o.workers);
      flag(args, "--embedding-threads", o.embeddingThreads);
      flag(args, "--embedding-batch-size", o.embeddingBatchSize);
      flag(args, "--embedding-sub-batch-size", o.embeddingSubBatchSize);
      flag(args, "--embedding-device", o.embeddingDevice);
      flag(args, "--embedding-base-url", o.embeddingBaseUrl);
      flag(args, "--embedding-model", o.embeddingModel);
      flag(args, "--embedding-auth-token", o.embeddingAuthToken);
      flag(args, "--embedding-dims", o.embeddingDims);

      let indexStatus = null;
      let statusError = null;
      const stateRoot = String(rt.cwd).replace(/[\/]+$/, "") + "/.gitnexus";
      const metadataPath = stateRoot + "/gitnexus.json";
      const workerPath = stateRoot + "/auto-index.worker.json";
      let workerInfo = null;
      try {
        workerInfo = JSON.parse((await host.read({ on: rt.on }, workerPath)).text);
      } catch {}
      if (Number.isInteger(workerInfo?.pid) && workerInfo.pid > 0) {
        try {
          const workerState = await exec(
            rt.on,
            rt.cwd,
            ["node", "-e", "try{process.kill(Number(process.argv[1]),0);process.stdout.write('alive')}catch{process.stdout.write('dead')}", String(workerInfo.pid)],
            { timeoutMs: 1500 },
          );
          if (workerState !== "alive") workerInfo = null;
        } catch {
          // Fail safe: an uncertain liveness probe must not start a competing DB writer.
        }
      }
      const workerPresent = Boolean(workerInfo);
      let metadata = null;
      try { metadata = JSON.parse((await host.read({ on: rt.on }, metadataPath)).text); } catch {}
      if (workerPresent) {
        indexStatus = { schemaVersion: 1, repository: rt.cwd, status: "rebuilding" };
      } else if (!metadata) {
        indexStatus = { schemaVersion: 1, repository: rt.cwd, error: "not-indexed" };
      } else {
        let fastCurrent = false;
        try {
          const [head, dirty, cliVersion] = await Promise.all([
            exec(rt.on, rt.cwd, ["git", "rev-parse", "HEAD"], { timeoutMs: 2500 }),
            exec(rt.on, rt.cwd, ["git", "status", "--porcelain=v1", "--untracked-files=normal"], { timeoutMs: 2500 }),
            exec(rt.on, rt.cwd, ["gitnexus", "--version"], { timeoutMs: 2500 }),
          ]);
          const scopeFailures = metadata.scopeExtractionFailures;
          const scopeFailureTotal = scopeFailures === undefined
            ? 0
            : Number.isInteger(scopeFailures?.total) && scopeFailures.total >= 0
              ? scopeFailures.total
              : null;
          const metadataComplete = !metadata.incrementalInProgress &&
            !metadata.graphWriteCollapsed &&
            metadata.scopeExtractionReceipt === 1 &&
            scopeFailureTotal === 0 &&
            !metadata.embeddingCheckpoint;
          fastCurrent = metadataComplete &&
            metadata.lastCommit === String(head).trim() &&
            String(dirty).trim() === "" &&
            metadata.runnerIdentity?.cliVersion === String(cliVersion).trim();
          if (fastCurrent) {
            indexStatus = {
              schemaVersion: 1,
              repository: rt.cwd,
              status: "up-to-date",
              source: "metadata-fast-path",
            };
          }
        } catch {}
        if (!fastCurrent) {
          try {
            indexStatus = await exec(rt.on, rt.cwd, ["gitnexus", "status", "--json"], { timeoutMs: 6000 });
          } catch (error) {
            statusError = error instanceof Error ? error.message : String(error);
          }
        }
      }

      const wantsPdg = requestedPdg && metadata?.pdg !== true;
      const wantsEmbeddings = requestedEmbeddings !== false &&
        !(Number.isFinite(metadata?.stats?.embeddings) && metadata.stats.embeddings > 0);
      const explicitRefresh = Boolean(
        o.force || wantsPdg || o.dropEmbeddings || o.skills || o.branch || o.name || wantsEmbeddings
      );
      const explicitFollowUp = Boolean(
        o.force || o.dropEmbeddings || o.skills || o.branch || o.name ||
        Object.hasOwn(o, "pdg") || Object.hasOwn(o, "embeddings") || o.indexOnly === false
      );
      const ready = indexStatus?.status === "up-to-date" && !explicitRefresh;
      const hook = await api.installHook(target);
      let refresh = null;
      if (!ready) {
        if (workerPresent && !explicitFollowUp) {
          refresh = {
            status: "running",
            pid: workerInfo?.pid ?? null,
            logPath: stateRoot + "/auto-index.log",
          };
        } else {
          if (!hook?.helperPath) {
            throw new Error(`GitNexus index needs refresh but auto-index helper is unavailable (${hook?.status || "unknown hook status"})`);
          }
          refresh = await exec(
            rt.on,
            rt.cwd,
            ["node", hook.helperPath, hook.repoRoot || rt.cwd, "host-analyze", JSON.stringify(args)],
            { timeoutMs: 8000 },
          );
        }
      }
      const indexState = ready
        ? "up-to-date"
        : indexStatus?.error === "not-indexed"
          ? "missing"
          : indexStatus?.status || "unknown";
      return {
        status: ready ? "ready" : "rebuilding",
        repository: hook?.repoRoot || rt.cwd,
        index: { state: indexState, detail: indexStatus, statusError },
        refresh,
        hook,
        files: {
          localState,
          contextFiles: indexOnly
            ? { mode: "not-generated", action: "none" }
            : {
                mode: "project-files",
                action: "review-and-commit-or-revert",
                note: "Non-index-only GitNexus analysis may update AGENTS.md, CLAUDE.md, and skill context. These are project artifacts and are intentionally not auto-ignored.",
              },
        },
      };
    },
    query: (search, o = {}) => {
      const a = ["gitnexus", "query", String(search)];
      repoFlags(a, o); flag(a, "--context", o.context); flag(a, "--goal", o.goal);
      flag(a, "--limit", o.limit); flag(a, "--content", !!o.content);
      return run(a, o);
    },
    context: (name, o = {}) => {
      const a = ["gitnexus", "context"];
      if (name !== undefined && name !== null && name !== "") a.push(String(name));
      repoFlags(a, o); flag(a, "--uid", o.uid); flag(a, "--file", o.file);
      flag(a, "--limit", o.limit); flag(a, "--content", !!o.content);
      return run(a, o);
    },
    impact: (target, o = {}) => {
      const a = ["gitnexus", "impact"];
      if (target !== undefined && target !== null && target !== "") a.push(String(target));
      repoFlags(a, o); flag(a, "--direction", o.direction); flag(a, "--mode", o.mode);
      flag(a, "--line", o.line); flag(a, "--uid", o.uid); flag(a, "--file", o.file);
      flag(a, "--kind", o.kind); flag(a, "--depth", o.depth); flag(a, "--include-tests", !!o.includeTests);
      flag(a, "--limit", o.limit); flag(a, "--offset", o.offset); flag(a, "--summary-only", !!o.summaryOnly);
      return run(a, o);
    },
    trace: (from, to, o = {}) => {
      const a = ["gitnexus", "trace", String(from), String(to)];
      repoFlags(a, o); flag(a, "--from-uid", o.fromUid); flag(a, "--from-file", o.fromFile);
      flag(a, "--to-uid", o.toUid); flag(a, "--to-file", o.toFile); flag(a, "--depth", o.depth);
      flag(a, "--include-tests", !!o.includeTests);
      return run(a, o);
    },
    cypher: (query, o = {}) => {
      const a = ["gitnexus", "cypher", String(query)];
      repoFlags(a, o); flag(a, "--limit", o.limit);
      return run(a, o);
    },
    detectChanges: (o = {}) => {
      const a = ["gitnexus", "detect-changes"];
      repoFlags(a, o); flag(a, "--scope", o.scope); flag(a, "--base-ref", o.baseRef); flag(a, "--limit", o.limit);
      return run(a, o);
    },
    check: (o = {}) => {
      const a = ["gitnexus", "check"];
      repoFlags(a, o); flag(a, "--cycles", !!o.cycles); flag(a, "--json", true);
      return run(a, o);
    },
    status: (cwd) => {
      const target = String(cwd || "").trim();
      if (!target) throw new Error("status(cwd) requires an explicit repository path; prefer gitnexus.repo(path).status()");
      return run(["gitnexus", "status"], { cwd: target });
    },
  };
  return api;
}
