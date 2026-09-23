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
  const exec = async (on, cwd, argv) => {
    const cmd = argv.map(q).join(" ");
    const r = await host.run({ on, cwd, timeoutMs: 20000, maxOutputChars: 100000 }, cmd);
    const out = (r.stdout || "").trim();
    const err = (r.stderr || "").trim();
    let data = out;
    if (out) { try { data = JSON.parse(out); } catch {} }
    if (r.status !== 0) {
      const e = new Error(err || out || ("gitnexus exited " + r.status));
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
  const run = async (argv, o = {}) => { const rt = await runtimeFor(o); return exec(rt.on, rt.cwd, argv); };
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

  return {
    list: async () => { const [windows, wsl] = await Promise.all([exec(WIN, DEFAULT_WIN_CWD, ["gitnexus", "list"]), exec(WSL, DEFAULT_WSL_CWD, ["gitnexus", "list"])]); return { windows, wsl }; },
    skill: async (name) => {
      if (name === undefined || name === null || name === "") {
        const skills = await runNode(manifestScript);
        return {
          workflow: {
            existingRepo: "Use query/context/impact/trace against an indexed repository; select it with {repo} or work from its path.",
            newRepo: "Choose the repository execution world before cloning. For a Windows destination, run git clone with windows-bash and use a Windows path such as C:/Users/me/projects/repo. For a native WSL destination, run git clone with wsl-ubuntu and use a Linux path such as /home/me/projects/repo. Do not substitute a Windows path into the WSL clone command or vice versa. Existing /mnt/<drive>/... paths are accepted as WSL spellings of Windows-hosted repositories and are routed to the Windows GitNexus by analyze(). Then use the task-specific skill before exploring the graph.",
            examples: { windows: "await host.run({on: 'windows-bash'}, 'git clone <url> C:/Users/me/projects/repo'); await g.analyze('C:/Users/me/projects/repo', {skills:true, embeddings:true});", wsl: "await host.run({on: 'wsl-ubuntu'}, 'git clone <url> /home/me/projects/repo'); await g.analyze('/home/me/projects/repo', {skills:true, embeddings:true});" },
            note: "clone is a Host/shell concern, not a GitNexus method. analyze may update GitNexus index metadata and, unless indexOnly is set, GitNexus may also inject/update its normal AGENTS.md/CLAUDE.md/skill context files."
          },
          skills
        };
      }
      const key = String(name);
      if (!/^[A-Za-z0-9._-]+$/.test(key)) throw new Error("invalid skill name");
      return runNode(readSkillScript, [key]);
    },
    analyze: (path, o = {}) => {
      const target = String(path || "").trim();
      if (!target) throw new Error("analyze(path) requires a non-empty repository path");
      const rt = runtimeForPath(target);
      const a = ["gitnexus", "analyze", rt.cwd];
      flag(a, "--force", !!o.force);
      if (o.embeddings !== undefined && o.embeddings !== false) {
        a.push("--embeddings");
        if (o.embeddings !== true) a.push(String(o.embeddings));
      }
      flag(a, "--drop-embeddings", !!o.dropEmbeddings);
      flag(a, "--skills", !!o.skills);
      flag(a, "--skip-agents-md", !!o.skipAgentsMd);
      flag(a, "--pdg", !!o.pdg);
      flag(a, "--default-branch", o.defaultBranch);
      flag(a, "--branch", o.branch);
      flag(a, "--no-stats", !!o.noStats);
      flag(a, "--self-commit", !!o.selfCommit);
      flag(a, "--skip-skills", !!o.skipSkills);
      flag(a, "--index-only", !!o.indexOnly);
      flag(a, "--skip-git", !!o.skipGit);
      flag(a, "--name", o.name);
      flag(a, "--allow-duplicate-name", !!o.allowDuplicateName);
      flag(a, "--verbose", !!o.verbose);
      flag(a, "--max-file-size", o.maxFileSize);
      flag(a, "--worker-timeout", o.workerTimeout);
      flag(a, "--workers", o.workers);
      flag(a, "--embedding-threads", o.embeddingThreads);
      flag(a, "--embedding-batch-size", o.embeddingBatchSize);
      flag(a, "--embedding-sub-batch-size", o.embeddingSubBatchSize);
      flag(a, "--embedding-device", o.embeddingDevice);
      flag(a, "--embedding-base-url", o.embeddingBaseUrl);
      flag(a, "--embedding-model", o.embeddingModel);
      flag(a, "--embedding-auth-token", o.embeddingAuthToken);
      flag(a, "--embedding-dims", o.embeddingDims);
      return exec(rt.on, rt.cwd, a);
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
    status: (cwd) => run(["gitnexus", "status"], { cwd: cwd || DEFAULT_WSL_CWD }),
  };
}
