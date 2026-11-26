import { existsSync, readFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BACKEND_PREFIX = "@@GITNEXUS_HOST@@";
const DEFAULT_QUERY_TIMEOUT_MS = 60000;
const BACKEND_PROTOCOL_VERSION = 2;
const BACKEND_WORKER_PATH = fileURLToPath(new URL("./gitnexus-backend-worker.mjs", import.meta.url));
const toWslPath = (value) => String(value).replace(/^([A-Za-z]):[\\/]/, (_, drive) => "/mnt/" + drive.toLowerCase() + "/").replace(/\\/g, "/");

class GitNexusHttpBackendClient {
  constructor({ key, port, token, drop }) { this.key = key; this.port = port; this.token = token; this.drop = drop; this.closed = false; }
  async call(method, params, timeoutMs = DEFAULT_QUERY_TIMEOUT_MS) {
    if (this.closed) throw new Error("GitNexus WSL backend is closed");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch("http://127.0.0.1:" + this.port + "/call", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + this.token },
        body: JSON.stringify({ method, params }),
        signal: controller.signal,
      });
      const text = await response.text();
      let payload;
      try { payload = JSON.parse(text); } catch { throw new Error("GitNexus WSL backend returned invalid JSON: " + text.slice(0, 500)); }
      if (!response.ok || payload.ok !== true) throw new Error(payload.error || ("GitNexus WSL backend HTTP " + response.status));
      return payload.result;
    } catch (error) {
      if (error?.name !== "AbortError") { this.closed = true; this.drop(this.key, this); }
      throw error?.name === "AbortError" ? new Error("GitNexus backend call timed out after " + timeoutMs + "ms: " + method) : error;
    } finally { clearTimeout(timer); }
  }
}

class GitNexusBackendClient {
  constructor(child, key, drop) {
    this.child = child;
    this.key = key;
    this.drop = drop;
    this.nextId = 1;
    this.pending = new Map();
    this.stdout = "";
    this.stderr = "";
    this.closed = false;
    this.protocolVersion = BACKEND_PROTOCOL_VERSION;
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.readyTimer = setTimeout(() => this.fail(new Error("GitNexus backend worker startup timed out")), 15000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => this.onStdout(chunk));
    child.stderr.on("data", chunk => { this.stderr = (this.stderr + chunk).slice(-16000); });
    child.on("error", error => this.fail(error));
    child.on("exit", (code, signal) => this.fail(new Error("GitNexus backend worker exited" + (code !== null ? " code=" + code : "") + (signal ? " signal=" + signal : ""))));
  }
  onStdout(chunk) {
    this.stdout += chunk;
    while (true) {
      const nl = this.stdout.indexOf("\n");
      if (nl < 0) break;
      const line = this.stdout.slice(0, nl);
      this.stdout = this.stdout.slice(nl + 1);
      const at = line.indexOf(BACKEND_PREFIX);
      if (at < 0) continue;
      let msg;
      try { msg = JSON.parse(line.slice(at + BACKEND_PREFIX.length)); } catch { continue; }
      if (msg.type === "ready") {
        clearTimeout(this.readyTimer);
        this.resolveReady(msg);
        continue;
      }
      if (msg.type === "started") {
        const pending = this.pending.get(msg.id);
        if (!pending || pending.started) continue;
        pending.started = true;
        clearTimeout(pending.timer);
        pending.timer = setTimeout(() => this.expire(pending, "execution"), pending.timeoutMs);
        continue;
      }
      if (msg.type !== "result") continue;
      const pending = this.pending.get(msg.id);
      if (!pending) continue;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(msg.error || "GitNexus backend call failed"));
    }
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.readyTimer);
    const detail = this.stderr.trim();
    const failure = detail ? new Error(error.message + "\n" + detail) : error;
    this.rejectReady(failure);
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(failure); }
    this.pending.clear();
    this.drop(this.key, this);
  }
  expire(pending, phase) {
    if (this.closed || !this.pending.has(pending.id)) return;
    this.fail(new Error("GitNexus backend " + phase + " timed out after " +
      (phase === "queue" ? pending.queueTimeoutMs : pending.timeoutMs) +
      "ms: " + pending.method));
    // The worker may still be running synchronously. Do not reuse it.
    this.child.kill();
  }
  async call(method, params, timeoutMs = DEFAULT_QUERY_TIMEOUT_MS) {
    await this.ready;
    if (this.closed || !this.child.stdin.writable) throw new Error("GitNexus backend worker is not writable");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const queueTimeoutMs = Math.max(120000, timeoutMs * 3);
      const pending = { id, method, timeoutMs, queueTimeoutMs, started: false, resolve, reject, timer: null };
      pending.timer = setTimeout(() => this.expire(pending, "queue"), queueTimeoutMs);
      this.pending.set(id, pending);
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n", error => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id); clearTimeout(pending.timer); reject(error);
      });
    });
  }
}

export { GitNexusBackendClient };

const defaultBackendFactory = async ({ on, cwd, packageRoot, clientCache }) => {
  const key = on + "\u0000" + packageRoot;
  const prior = clientCache.get(key);
  if (prior && !prior.closed && prior.protocolVersion === BACKEND_PROTOCOL_VERSION) return prior;
  if (prior && !prior.closed) {
    if (prior.pending?.size > 0) return prior;
    prior.child?.kill();
    prior.fail(new Error("GitNexus backend protocol upgraded"));
  }
  if (on.startsWith("wsl-")) throw new Error("WSL backends must be launched through the Host WSL profile");
  const child = spawn(process.execPath, [BACKEND_WORKER_PATH, packageRoot], { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const client = new GitNexusBackendClient(child, key, (k, value) => { if (clientCache.get(k) === value) clientCache.delete(k); });
  clientCache.set(key, client);
  await client.ready;
  return client;
};

const AUTO_INDEX_SOURCE = readFileSync(new URL("./gitnexus-auto-index.cjs", import.meta.url), "utf8");
const HOOK_MARKER = "# gitnexus-host-auto-index";
// Hook wrappers may exec a hook under .git/hooks even when core.hooksPath
// points elsewhere. Always resolve the effective helper, not dirname($0).
const HOOK_HELPER_COMMAND = 'node "$(git rev-parse --path-format=absolute --git-path hooks 2>/dev/null)/gitnexus-auto-index.cjs" "$repo_root" "${0##*/}" >/dev/null 2>&1 || true';
const LEGACY_HOOK_HELPER_COMMAND = 'node "$(dirname "$0")/gitnexus-auto-index.cjs" "$repo_root" "${0##*/}" >/dev/null 2>&1 || true';
const LOCAL_STATE_MARKER = "# gitnexus-host-local-state";
const LOCAL_STATE_PATTERN = "/.gitnexus/";
const USAGE_SKILL = Object.freeze({
  purpose: "Decide whether this repository should enter a persistent GitNexus analysis environment; do not enable GitNexus merely because one local query could use a graph.",
  quickStart: Object.freeze([
    "host.ns.repo ??= (await host.elevated.load('gitnexus')).repo(path); // repo(path) is synchronous: no await; keep one stable host.ns key per repository binding",
    "const result = await host.ns.repo.query('structural question'); // await actual I/O/computation",
  ]),
  admission: [
    "Admit GitNexus when this is repository coding or code understanding and the repository is expected to receive sustained work where architecture, cross-file relations, impact, execution flow, or multi-hop structure will be queried repeatedly.",
    "Admit it when the repository is large or unfamiliar enough that repeated manual structure recovery is likely to dominate future work, not just one search.",
    "Once admitted, use the full GitNexus environment by default (persistent index, PDG, embeddings, hook-maintained freshness) instead of making the agent repeatedly choose individual readiness features.",
  ],
  doNotAdmit: [
    "Do not provision GitNexus just to solve one ordinary debugging question, locate one symbol, or make one tightly local edit; use rg/read/tests/runtime tools directly unless the repository is already admitted.",
    "Do not use it for system maintenance, service/process diagnosis, environment or package setup, filesystem/network work, or other non-repository tasks.",
    "Do not treat one relational question as sufficient reason to pay repository-wide indexing cost when the remaining work is expected to be small.",
  ],
  admittedRepoUse: [
    "Keep the bound repo facade on host.ns across applies instead of reloading GitNexus just to reacquire the same repository; use a distinct host.ns key for each simultaneously used repository.",
    "For a repository already admitted to GitNexus, use query/context/impact/trace/cypher whenever they are the shortest way to answer the structural question; source reads remain authoritative for implementation detail.",
    "Do not follow a successful structural query with rg merely as a precaution. Use exact search afterward only for exhaustive literal-occurrence/absence checks or when the returned evidence gives a concrete missing-token hypothesis.",
    "impact/detectChanges/check are available tools, not mandatory edit or commit gates unless the user or task explicitly adopts such a workflow.",
  ],
  maintenance: "Indexing, embeddings, PDG, hooks, workers, and generated context are environment lifecycle concerns. The default analyze() intentionally provisions the full analysis environment; agents should not micro-manage those feature flags during ordinary work.",
  toolChoice: Object.freeze({
    query: "Semantic/concept search or unknown-location execution-flow discovery in an admitted repository.",
    context: "Structural neighborhood of a known symbol.",
    impact: "Explicit dependency or blast-radius question.",
    trace: "Multi-hop path between two symbols.",
    cypher: "A structural relation naturally stated as a graph query.",
    detectChanges: "Explicit change-impact analysis; not a default pre-commit gate.",
    check: "Explicit graph invariant analysis; not a default validation step.",
  }),
});

export default async ({ host, backendFactory, background } = {}) => {
  if (!host) throw new Error("GitNexus elevated factory requires host");
  const backendClients = host.ns.gitnexusBackendClients instanceof Map ? host.ns.gitnexusBackendClients : new Map();
  host.ns.gitnexusBackendClients = backendClients;
  const WSL = "wsl-ubuntu";
  const WIN = "windows-bash";
  const DEFAULT_WSL_CWD = "/home/" + (String(process.env.MCP_WSL_USER || "").trim() || os.userInfo().username) + "/projects";
  const DEFAULT_WIN_CWD = path.join(os.homedir(), "projects").replace(/\\/g, "/");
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
  const windowsGitRoot = (target) => {
    if (!isWindowsPath(target)) return null;
    let dir = path.resolve(target);
    try { if (statSync(dir).isFile()) dir = path.dirname(dir); }
    catch { return null; }
    while (true) {
      if (existsSync(path.join(dir, ".git"))) return dir.replace(/\\/g, "/");
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  };
  const windowsGitExclude = (repoRoot) => {
    if (!isWindowsPath(repoRoot)) return null;
    const dotGit = path.join(repoRoot, ".git");
    if (!existsSync(dotGit)) return null;
    let gitDir = dotGit;
    if (statSync(dotGit).isFile()) {
      const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)\s*$/im);
      if (!pointer) return null;
      gitDir = path.resolve(repoRoot, pointer[1].trim());
      const common = path.join(gitDir, "commondir");
      if (existsSync(common)) gitDir = path.resolve(gitDir, readFileSync(common, "utf8").trim());
    }
    return path.join(gitDir, "info", "exclude").replace(/\\/g, "/");
  };
  const q = (v) => "'" + String(v).replace(/'/g, "'\"'\"'") + "'";
  const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  const wslBackendFactory = async ({ on, cwd, packageRoot }) => {
    const key = on + "\u0000" + packageRoot;
    const prior = backendClients.get(key);
    if (prior && !prior.closed) return prior;
    const token = [host.id || "flow", Date.now(), Math.random().toString(16).slice(2)].join("-");
    const safe = token.replace(/[^A-Za-z0-9_.-]/g, "_");
    const readyFile = "/tmp/gitnexus-host-" + safe + ".json";
    const logFile = "/tmp/gitnexus-host-" + safe + ".log";
    const workerPath = toWslPath(BACKEND_WORKER_PATH);
    const launch = [
      "rm -f " + q(readyFile),
      "(nohup node " + q(workerPath) + " " + q(packageRoot) + " --http " + q(readyFile) + " " + q(token) +
        " >" + q(logFile) + " 2>&1 </dev/null &)",
    ].join("; ");
    const started = await host.run({ on, cwd, timeoutMs: 3000, maxOutputChars: 4000 }, launch);
    if (started.status !== 0) throw new Error(started.error?.message || started.stderr || "failed to launch GitNexus WSL backend");
    let ready = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { ready = JSON.parse((await host.read({ on }, readyFile)).text); } catch {}
      if (Number.isInteger(ready?.port) && ready.port > 0) break;
      await delay(100);
    }
    if (!Number.isInteger(ready?.port) || ready.port <= 0) {
      let log = "";
      try { log = (await host.read({ on }, logFile)).text.slice(-4000); } catch {}
      throw new Error("GitNexus WSL backend startup timed out" + (log ? "\n" + log : ""));
    }
    host.run({ on, cwd, timeoutMs: 1500, maxOutputChars: 1000 }, "rm -f " + q(readyFile)).catch(() => {});
    const client = new GitNexusHttpBackendClient({
      key, port: ready.port, token,
      drop: (k, value) => { if (backendClients.get(k) === value) backendClients.delete(k); },
    });
    backendClients.set(key, client);
    return client;
  };
  const graphBackendFactory = backendFactory || ((args) => args.on.startsWith("wsl-")
    ? wslBackendFactory(args)
    : defaultBackendFactory({ ...args, clientCache: backendClients }));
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
  const readMetadata = async (rt, metadataPath) => {
    try {
      return JSON.parse((await host.read({ on: rt.on }, metadataPath)).text);
    } catch {
      return null;
    }
  };
  const packageRootPromises = host.ns.gitnexusPackageRootPromises instanceof Map ? host.ns.gitnexusPackageRootPromises : new Map();
  host.ns.gitnexusPackageRootPromises = packageRootPromises;
  const gitnexusPackageRoot = async (rt) => {
    // Older factory versions could leave a rejected promise in this flow-wide
    // map indefinitely. On reload, discard it and perform one fresh lookup.
    const cached = packageRootPromises.get(rt.on);
    if (cached) {
      try { return await cached; }
      catch {
        if (packageRootPromises.get(rt.on) === cached) packageRootPromises.delete(rt.on);
      }
    }
    if (!packageRootPromises.has(rt.on)) {
      const attempt = (async () => {
        // On Windows, npm.cmd startup may exceed 2.5s even when it succeeds.
        const npmRoot = String(await exec(rt.on, rt.cwd, ["npm", "root", "-g"], { timeoutMs: 10000 })).trim();
        if (!npmRoot) throw new Error("could not resolve global npm root for GitNexus");
        return npmRoot.replace(/[\\/]+$/, "") + "/gitnexus";
      })();
      packageRootPromises.set(rt.on, attempt);
      // Do not permanently cache a transient npm startup failure.
      attempt.catch(() => {
        if (packageRootPromises.get(rt.on) === attempt) packageRootPromises.delete(rt.on);
      });
    }
    return packageRootPromises.get(rt.on);
  };
  const CODING_STATUS_SCRIPT = `(async()=>{/* gitnexus-host-coding-status */
const fs=require('node:fs'),path=require('node:path');const {pathToFileURL}=require('node:url');
const pkg=process.argv[1],cwd=process.argv[2],limit=10;const imp=(p)=>import(pathToFileURL(path.join(pkg,p)).href);
const rm=await imp('dist/storage/repo-manager.js'),git=await imp('dist/storage/git.js'),fresh=await imp('dist/core/index-freshness.js'),driftMod=await imp('dist/core/index-content-drift.js');
const describe=(d)=>{if(!d)return{status:'not-checked'};if(d.kind==='current')return{status:'current',coveredFiles:d.coveredFileCount};if(d.kind==='unmeasurable')return{status:'unmeasurable',reason:d.reason};return{status:'drifted',counts:{changed:d.changed.length,added:d.added.length,deleted:d.deleted.length},changed:d.changed.slice(0,limit),added:d.added.slice(0,limit),deleted:d.deleted.slice(0,limit),truncated:{changed:d.changed.length>limit,added:d.added.length>limit,deleted:d.deleted.length>limit}}};
const repo=await rm.findRepo(cwd);if(!repo){console.log(JSON.stringify({schemaVersion:1,repository:cwd,error:'not-indexed'}));return}
const currentCommit=git.getCurrentCommit(repo.repoPath),currentBranch=git.getCurrentBranch(repo.repoPath);let activeMeta=repo.meta,workspaceIndexBranch=null;
if(currentBranch&&repo.meta.branch&&currentBranch!==repo.meta.branch){const {metaPath}=rm.getStoragePaths(repo.repoPath,currentBranch),branchMeta=await rm.loadMeta(path.dirname(metaPath));if(branchMeta)activeMeta=branchMeta;else workspaceIndexBranch=repo.meta.branch??null}
const incompleteReasons=fresh.getIndexIncompleteReasons(activeMeta),commitCurrent=currentCommit===activeMeta.lastCommit;
const drift=commitCurrent&&incompleteReasons.length===0&&currentCommit!==''?await driftMod.detectIndexContentDrift(repo.repoPath,activeMeta.fileHashes,activeMeta.indexCoverage):undefined;
const contentCurrent=drift===undefined||drift.kind==='current'||(drift.kind==='unmeasurable'&&drift.reason==='no-file-hashes'&&!git.isWorkingTreeDirty(repo.repoPath));
let currentCliVersion=null;try{currentCliVersion=JSON.parse(fs.readFileSync(path.join(pkg,'package.json'),'utf8')).version??null}catch{}
const indexedCliVersion=activeMeta.runnerIdentity?.cliVersion??null,versionCurrent=!!indexedCliVersion&&!!currentCliVersion&&indexedCliVersion===currentCliVersion;
console.log(JSON.stringify({schemaVersion:1,repository:repo.repoPath,branch:currentBranch,workspaceIndexBranch,index:{indexedAt:activeMeta.indexedAt,commit:activeMeta.lastCommit,cliVersion:indexedCliVersion,analyzerVersionStatus:versionCurrent?'current':'stale-or-unknown',provenanceStatus:'not-checked',incompleteReasons},current:{commit:currentCommit,cliVersion:currentCliVersion},contentDrift:describe(drift),status:commitCurrent&&versionCurrent&&incompleteReasons.length===0&&contentCurrent&&!workspaceIndexBranch?'up-to-date':'stale',pdg:!!activeMeta.pdg,embeddings:activeMeta.stats?.embeddings??0,stats:activeMeta.stats??null}));
})().catch(e=>{console.error(e&&e.stack||e);process.exit(1)})`;
  const codingStatus = async (target) => {
    const rt = runtimeForPath(target);
    const packageRoot = await gitnexusPackageRoot(rt);
    const line = ["node", "-e", q(CODING_STATUS_SCRIPT), q(packageRoot), q(rt.cwd)].join(" ");
    // On large working trees, content-drift inspection may exceed the ordinary
    // Host apply deadline even though it is progressing normally.
    const run = () => host.run({ on: rt.on, cwd: rt.cwd, timeoutMs: 60000, maxOutputChars: 100000 }, line);
    const r = background?.deadline?.runPaused
      ? await background.deadline.runPaused(run)
      : await run();
    const out = (r.stdout || "").trim();
    if (r.status !== 0) throw new Error(r.error?.message || (r.stderr || "").trim() || out || "GitNexus coding status failed");
    try { return JSON.parse(out); } catch { throw new Error("GitNexus coding status returned invalid JSON"); }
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
  const numericOption = (value) => {
    if (value === undefined || value === null || value === "") return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  };
  const graphCall = async (method, params, o = {}, timeoutMs = DEFAULT_QUERY_TIMEOUT_MS) => {
    if (!o.cwd && !o.repo) {
      throw new Error("GitNexus repository is not bound; use gitnexus.repo(path) or pass an explicit repo/cwd");
    }
    const rt = await runtimeFor(o);
    const packageRoot = await gitnexusPackageRoot(rt);
    const backend = await graphBackendFactory({ on: rt.on, cwd: rt.cwd, packageRoot });
    const effectiveTimeoutMs = o.timeoutMs === undefined ? timeoutMs : Number(o.timeoutMs);
    if (!Number.isSafeInteger(effectiveTimeoutMs) || effectiveTimeoutMs <= 0) {
      throw new TypeError("GitNexus timeoutMs must be a positive integer in milliseconds");
    }
    const invoke = () => backend.call(method, params, effectiveTimeoutMs);
    // The native backend can legitimately take longer than a Host apply's
    // ordinary deadline; the worker call itself remains bounded above.
    const result = background?.deadline?.runPaused
      ? await background.deadline.runPaused(invoke)
      : await invoke();
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const failed = (typeof result.error === "string" && result.error.trim()) || result.partial === true;
      if (failed) {
        const error = new Error(typeof result.error === "string" && result.error.trim() ? result.error : "GitNexus returned a partial result");
        error.result = result;
        throw error;
      }
    }
    return result;
  };
  const capContext = (result, rawLimit) => {
    const limit = numericOption(rawLimit);
    if (!Number.isInteger(limit) || limit <= 0 || !result || typeof result !== "object") return result;
    for (const dir of [result.incoming, result.outgoing]) {
      if (!dir || typeof dir !== "object") continue;
      for (const key of Object.keys(dir)) if (Array.isArray(dir[key])) dir[key] = dir[key].slice(0, limit);
    }
    if (Array.isArray(result.typed_properties)) result.typed_properties = result.typed_properties.slice(0, limit);
    if (Array.isArray(result.processes)) result.processes = result.processes.slice(0, limit);
    return result;
  };
  const capCypher = (result, rawLimit) => {
    const limit = numericOption(rawLimit);
    if (!Number.isInteger(limit) || limit <= 0) return result;
    if (Array.isArray(result)) { result.splice(limit); return result; }
    if (result && typeof result === "object" && typeof result.row_count === "number") {
      if (typeof result.markdown === "string" && result.row_count > limit) result.markdown = result.markdown.split("\n").slice(0, 2 + limit).join("\n");
      result.row_count = Math.min(result.row_count, limit);
    }
    return result;
  };
  const queryContentProjection = async (result, o = {}) => {
    if (!result || typeof result !== "object" || !Array.isArray(result.definitions) || result.definitions.length === 0) {
      return result;
    }
    const maxDefinitions = Math.max(1, Math.min(20, Number.isInteger(Number(o.contentDefinitions)) ? Number(o.contentDefinitions) : 8));
    const maxChars = Math.max(1000, Math.min(50000, Number.isFinite(Number(o.contentChars)) ? Number(o.contentChars) : 12000));
    const perDefinitionChars = Math.max(500, Math.min(10000, Number.isFinite(Number(o.contentCharsPerDefinition)) ? Number(o.contentCharsPerDefinition) : 3000));
    const contextLines = Math.max(0, Math.min(20, Number.isInteger(Number(o.contentContextLines)) ? Number(o.contentContextLines) : 3));
    const maxLines = Math.max(10, Math.min(500, Number.isInteger(Number(o.contentLinesPerDefinition)) ? Number(o.contentLinesPerDefinition) : 120));
    const rt = await runtimeFor(o);
    const root = String(rt.cwd || "").replace(/[\\/]+$/, "");
    const sourcePath = (filePath) => {
      const file = String(filePath || "").trim();
      if (!file) return null;
      if (isWindowsPath(file) || isMntWindowsPath(file) || file.startsWith("/")) return file;
      return root + "/" + file.replace(/^[.][\\/]/, "").replace(/^[\\/]+/, "");
    };
    const candidates = result.definitions
      .map((definition, index) => ({ definition, index }))
      .filter(({ definition }) => definition && typeof definition === "object" && definition.filePath && Number.isInteger(Number(definition.startLine)))
      .slice(0, maxDefinitions);
    const reads = await Promise.all(candidates.map(async ({ definition, index }) => {
      const start = Math.max(1, Number(definition.startLine) - contextLines);
      const declaredEnd = Number.isInteger(Number(definition.endLine)) ? Number(definition.endLine) : Number(definition.startLine);
      const end = Math.max(start, Math.min(declaredEnd + contextLines, start + maxLines - 1));
      const file = sourcePath(definition.filePath);
      if (!file) return { index, skipped: "missing-file" };
      try {
        const part = await host.read({ on: rt.on }, file, { startLine: start, endLine: end });
        return { index, startLine: start, endLine: end, text: part.text };
      } catch (error) {
        return { index, startLine: start, endLine: end, error: error instanceof Error ? error.message : String(error) };
      }
    }));
    let remaining = maxChars;
    let attached = 0;
    let truncated = candidates.length < result.definitions.filter(d => d?.filePath && Number.isInteger(Number(d.startLine))).length;
    const definitions = result.definitions.map((definition) => ({ ...definition }));
    for (const read of reads) {
      if (!read || typeof read.text !== "string" || remaining <= 0) {
        if (read?.text) truncated = true;
        continue;
      }
      const allowance = Math.min(perDefinitionChars, remaining);
      const full = read.text;
      const content = full.length <= allowance ? full : full.slice(0, allowance);
      if (content.length === 0) continue;
      definitions[read.index] = {
        ...definitions[read.index],
        content,
        contentStartLine: read.startLine,
        contentEndLine: read.endLine,
        ...(full.length > content.length ? { contentTruncated: true } : {}),
      };
      attached += 1;
      remaining -= content.length;
      if (full.length > content.length) truncated = true;
    }
    return {
      ...result,
      definitions,
      contentProjection: {
        mode: "bounded-source",
        definitions: attached,
        chars: maxChars - remaining,
        maxChars,
        truncated,
      },
    };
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
    excludePath = rt.on === WIN ? windowsGitExclude(repoRoot) : null;
    if (!excludePath) {
      try {
        excludePath = String(await exec(
          rt.on,
          repoRoot,
          ["git", "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
          { timeoutMs: 20000 },
        )).trim();
      } catch (error) {
        return { status: "unmanaged", reason: "exclude-path-unavailable", error: error instanceof Error ? error.message : String(error) };
      }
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
    repo: (path) => {
      const target = String(path || "").trim();
      if (!target) throw new Error("repo(path) requires a non-empty repository path");
      const initialRt = runtimeForPath(target);
      let resolved = null;
      let resolving = null;
      const resolveBinding = () => {
        if (resolved) return Promise.resolve(resolved);
        if (resolving) return resolving;
        resolving = (async () => {
          const directRoot = initialRt.on === WIN ? windowsGitRoot(initialRt.cwd) : null;
          const repoRoot = directRoot || String(await exec(
            initialRt.on,
            initialRt.cwd,
            ["git", "rev-parse", "--show-toplevel"],
            { timeoutMs: 20000 },
          )).trim();
          if (!repoRoot) throw new Error("GitNexus repository binding could not resolve a repository root");
          const rt = runtimeForPath(repoRoot);
          const localState = await ensureLocalStateIgnored(repoRoot, rt);
          resolved = Object.freeze({ repoRoot, rt, localState: Object.freeze(localState) });
          return resolved;
        })().catch((error) => {
          resolving = null;
          throw error;
        });
        return resolving;
      };
      const assertBoundOptions = (o = {}) => {
        if (Object.hasOwn(o, "repo") || Object.hasOwn(o, "cwd")) {
          throw new Error("repo-bound GitNexus does not allow repo/cwd overrides; bind a different repository object instead");
        }
      };
      const withBinding = (o, fn) => {
        assertBoundOptions(o);
        return resolveBinding().then(({ repoRoot }) => fn(repoRoot));
      };
      const facade = {
        requestedPath: target,
        get repository() { return resolved?.repoRoot || target; },
        get profile() { return resolved?.rt.on || initialRt.on; },
        get localState() { return resolved?.localState || null; },
        analyze: (o = {}) => withBinding(o, (repoRoot) => api.analyze(repoRoot, o)),
        installHook: () => resolveBinding().then(({ repoRoot }) => api.installHook(repoRoot)),
        query: (search, o = {}) => withBinding(o, (repoRoot) => api.query(search, boundOptions(repoRoot, o))),
        context: (name, o = {}) => withBinding(o, (repoRoot) => api.context(name, boundOptions(repoRoot, o))),
        impact: (target, o = {}) => withBinding(o, (repoRoot) => api.impact(target, boundOptions(repoRoot, o))),
        trace: (from, to, o = {}) => withBinding(o, (repoRoot) => api.trace(from, to, boundOptions(repoRoot, o))),
        cypher: (query, o = {}) => withBinding(o, (repoRoot) => api.cypher(query, boundOptions(repoRoot, o))),
        detectChanges: (o = {}) => withBinding(o, (repoRoot) => api.detectChanges(boundOptions(repoRoot, o))),
        check: (o = {}) => withBinding(o, (repoRoot) => api.check(boundOptions(repoRoot, o))),
        status: () => resolveBinding().then(({ repoRoot }) => api.status(repoRoot)),
        verifyStatus: () => resolveBinding().then(({ repoRoot }) => api.verifyStatus(repoRoot)),
      };
      return Object.freeze(facade);
    },
    skill: async (name) => {
      if (name !== undefined && name !== null && name !== "") {
        throw new Error("GitNexus upstream workflow documents are examples, not Host skills; use example(name)");
      }
      return USAGE_SKILL;
    },
    examples: async () => {
      const upstream = await runNode(manifestScript);
      return upstream.map(item => ({
        name: item.name,
        description: item.description,
        bytes: item.bytes,
        status: "upstream-example",
        note: "Reference workflow only; its trigger/checklist language is not Host policy.",
      }));
    },
    example: async (name) => {
      const key = String(name || "");
      if (!/^[A-Za-z0-9._-]+$/.test(key)) throw new Error("invalid example name");
      const upstream = await runNode(readSkillScript, [key]);
      return {
        ...upstream,
        status: "upstream-example",
        note: "This document is shipped by GitNexus upstream as one way to organize work. Its workflow requirements are not Host policy unless the user explicitly adopts them.",
      };
    },
    installHook: async (path) => {
      const target = String(path || "").trim();
      if (!target) throw new Error("installHook(path) requires a non-empty repository path");
      const rt = runtimeForPath(target);
      let repoRoot;
      let hooksDir;
      try {
        repoRoot = await exec(rt.on, rt.cwd, ["git", "rev-parse", "--show-toplevel"], { timeoutMs: 8000 });
        hooksDir = await exec(rt.on, rt.cwd, ["git", "rev-parse", "--path-format=absolute", "--git-path", "hooks"], { timeoutMs: 8000 });
      } catch (error) {
        return { status: "skipped", reason: "not-git-repository", error: error instanceof Error ? error.message : String(error) };
      }
      const joinPath = (base, name) => String(base).replace(/[\/]+$/, "") + "/" + name;
      const helperPath = joinPath(hooksDir, "gitnexus-auto-index.cjs");
      const profile = { on: rt.on };
      let helperCurrent = null;
      try { helperCurrent = (await host.read(profile, helperPath)).text; } catch {}
      const helperUpdated = helperCurrent !== AUTO_INDEX_SOURCE;
      if (helperUpdated) await host.write(profile, helperPath, AUTO_INDEX_SOURCE);

      const hooks = [];
      for (const name of ["post-commit", "post-merge"]) {
        const hookPath = joinPath(hooksDir, name);
        let current = "";
        try { current = (await host.read(profile, hookPath)).text; } catch {}
        const present = current.includes(HOOK_MARKER) || current.includes("gitnexus-auto-index.cjs");
        const firstLine = current.split(/\r?\n/, 1)[0] || "";
        const shellCompatible = !current || /^#!.*(?:\bsh\b|\bbash\b)/.test(firstLine);
        if (!present && !shellCompatible) {
          return { status: "conflict", reason: `existing-${name}-is-not-shell`, repoRoot, hooksDir, helperPath, helperUpdated };
        }
        hooks.push({ hookPath, current, present });
      }
      let status = "present";
      for (const { hookPath, current, present } of hooks) {
        if (present) {
          // Upgrade already-installed helpers; the old dirname($0) expression
          // can point at a delegated .git/hooks copy instead of core.hooksPath.
          if (current.includes(HOOK_MARKER) && current.includes(LEGACY_HOOK_HELPER_COMMAND)) {
            await host.write(profile, hookPath, current.replace(LEGACY_HOOK_HELPER_COMMAND, HOOK_HELPER_COMMAND));
            status = "installed";
          }
          continue;
        }
        const block = [
          HOOK_MARKER,
          'repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0',
          HOOK_HELPER_COMMAND,
          "",
        ].join("\n");
        if (!current) {
          await host.write(profile, hookPath, "#!/bin/sh\n" + block);
        } else if (/(?:^|\n)[ \t]*exit[ \t]+0[ \t]*(?:\n)?$/.test(current)) {
          const next = current.replace(/([ \t]*exit[ \t]+0[ \t]*(?:\n)?)$/, block + "$1");
          await host.write(profile, hookPath, next);
        } else {
          const prefix = current.endsWith("\n") ? "" : "\n";
          await host.write(profile, hookPath, current + prefix + block);
        }
        status = "installed";
      }
      try { await exec(rt.on, repoRoot, ["chmod", "+x", helperPath, ...hooks.map(hook => hook.hookPath)], { timeoutMs: 8000 }); } catch {}
      return { status, repoRoot, hooksDir, helperPath, helperUpdated };
    },
    analyze: async (path, o = {}) => {
      const target = String(path || "").trim();
      if (!target) throw new Error("analyze(path) requires a non-empty repository path");
      const rt = runtimeForPath(target);
      const localState = await ensureLocalStateIgnored(rt.cwd, rt);
      const requestedPdg = o.pdg !== undefined ? Boolean(o.pdg) : true;
      const requestedEmbeddings = o.embeddings !== undefined ? o.embeddings : 0;
      const requestedEmbeddingDevice = o.embeddingDevice !== undefined
        ? o.embeddingDevice
        : (rt.on === WIN && requestedEmbeddings !== false ? "dml" : undefined);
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
      flag(args, "--embedding-device", requestedEmbeddingDevice);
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
      const metadata = await readMetadata(rt, metadataPath);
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
            indexStatus = await api.status(target);
          } catch (error) {
            statusError = error instanceof Error ? error.message : String(error);
            indexStatus = {
              schemaVersion: 1,
              repository: rt.cwd,
              status: "unknown",
              source: "coding-status-probe-failed",
            };
          }
        }
      }

      const hasPdg = metadata?.pdg === true || (metadata?.pdg && typeof metadata.pdg === "object");
      const wantsPdg = requestedPdg && !hasPdg;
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
      const probeUnknown = indexStatus?.status === "unknown" && Boolean(statusError);
      const shouldRefresh = explicitRefresh || (!ready && !probeUnknown);
      const hook = await api.installHook(target);
      let refresh = null;
      if (shouldRefresh) {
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
        status: ready ? "ready" : refresh ? "rebuilding" : "unknown",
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
    query: async (search, o = {}) => {
      const upstreamFullContent = o.content === true || o.content === "full";
      const result = await graphCall("query", {
        search_query: String(search),
        task_context: o.context,
        goal: o.goal,
        limit: numericOption(o.limit),
        include_content: upstreamFullContent,
        repo: o.repo || o.cwd,
        branch: o.branch,
      }, o);
      if (upstreamFullContent || o.content === false) return result;
      return queryContentProjection(result, o);
    },
    context: async (name, o = {}) => capContext(await graphCall("context", {
      name: name !== undefined && name !== null && name !== "" ? String(name) : undefined,
      uid: o.uid,
      file_path: o.file,
      include_content: !!o.content,
      repo: o.repo || o.cwd,
      branch: o.branch,
    }, o), o.limit),
    impact: (target, o = {}) => graphCall("impact", {
      target: target !== undefined && target !== null && target !== "" ? String(target) : undefined,
      target_uid: o.uid,
      file_path: o.file,
      kind: o.kind,
      direction: o.direction || "upstream",
      mode: o.mode,
      ...(o.line !== undefined ? { line: numericOption(o.line) } : {}),
      maxDepth: numericOption(o.depth),
      includeTests: !!o.includeTests,
      limit: numericOption(o.limit),
      offset: numericOption(o.offset),
      summaryOnly: o.summaryOnly,
      repo: o.repo || o.cwd,
      branch: o.branch,
    }, o),
    trace: (from, to, o = {}) => graphCall("trace", {
      from: from !== undefined && from !== null && from !== "" ? String(from) : undefined,
      from_uid: o.fromUid,
      from_file: o.fromFile || o.file,
      to: to !== undefined && to !== null && to !== "" ? String(to) : undefined,
      to_uid: o.toUid,
      to_file: o.toFile,
      maxDepth: numericOption(o.depth),
      includeTests: !!o.includeTests,
      repo: o.repo || o.cwd,
      branch: o.branch,
    }, o),
    cypher: async (query, o = {}) => capCypher(await graphCall("cypher", {
      statement: String(query),
      repo: o.repo || o.cwd,
      branch: o.branch,
    }, o), o.limit),
    detectChanges: (o = {}) => graphCall("detect_changes", {
      scope: o.scope || "unstaged",
      base_ref: o.baseRef,
      repo: o.repo || o.cwd,
      branch: o.branch,
    }, o),
    check: (o = {}) => graphCall("check", {
      cycles: !!o.cycles,
      repo: o.repo || o.cwd,
      branch: o.branch,
    }, o),
    status: async (cwd) => {
      const target = String(cwd || "").trim();
      if (!target) throw new Error("status(cwd) requires an explicit repository path; prefer gitnexus.repo(path).status()");
      return codingStatus(target);
    },
    verifyStatus: (cwd) => {
      const target = String(cwd || "").trim();
      if (!target) throw new Error("verifyStatus(cwd) requires an explicit repository path; prefer gitnexus.repo(path).verifyStatus()");
      return run(["gitnexus", "status", "--json"], { cwd: target });
    },
  };
  return api;
}
