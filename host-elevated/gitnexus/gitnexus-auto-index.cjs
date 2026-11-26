#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function pathsFor(repoRoot) {
  const stateDir = path.join(repoRoot, '.gitnexus');
  return {
    stateDir,
    runnerPath: path.join(stateDir, 'run.cjs'),
    metadataPath: path.join(stateDir, 'gitnexus.json'),
    logPath: path.join(stateDir, 'auto-index.log'),
    pendingPath: path.join(stateDir, 'auto-index.pending.json'),
    lockPath: path.join(stateDir, 'auto-index.worker.json'),
  };
}

function appendLog(logPath, message) {
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`);
}

function readLiveWorker(lockPath) {
  try {
    const row = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return pidAlive(row.pid) ? row : null;
  } catch {
    return null;
  }
}

function writePending(pendingPath, request) {
  const tmp = `${pendingPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(request), 'utf8');
  fs.renameSync(tmp, pendingPath);
}

function installAnalyzerIdentityCache(childEnv) {
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
    : (process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'));
  const cacheDir = path.join(base, 'gitnexus-host', 'analyzer-identity');
  fs.mkdirSync(cacheDir, { recursive: true });
  childEnv.GITNEXUS_ANALYZER_IDENTITY_CACHE_DIR = cacheDir;
  if (process.platform === 'win32') childEnv.GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS = '1';
  return cacheDir;
}

const DEFAULT_ANALYZE_BUFFER_POOL_BYTES = 4 * 1024 * 1024 * 1024;

function installAnalyzeResourceDefaults(childEnv, repoRoot) {
  const key = 'GITNEXUS_LBUG_BUFFER_POOL_SIZE';
  if (childEnv[key] === undefined || childEnv[key] === '') {
    childEnv[key] = String(DEFAULT_ANALYZE_BUFFER_POOL_BYTES);
  }
  // Optional repo-local override; do not raise the ceiling for unrelated repos.
  const maxDbKey = 'GITNEXUS_LBUG_MAX_DB_SIZE';
  if (childEnv[maxDbKey] === undefined || childEnv[maxDbKey] === '') {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(repoRoot, '.gitnexus', 'auto-index-config.json'), 'utf8'));
      const bytes = config.maxDbSizeBytes;
      if (Number.isSafeInteger(bytes) && bytes > 0) childEnv[maxDbKey] = String(bytes);
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(`GitNexus auto-index config ignored: ${error.message}`);
    }
  }
  return childEnv[key];
}

function installGitRuntime(childEnv) {
  if (process.platform !== 'win32') return null;
  const candidates = [
    process.env.GIT_EXEC_PATH ? path.resolve(process.env.GIT_EXEC_PATH, '..', '..', 'bin') : null,
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'mingw64', 'bin') : null,
    process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'mingw64', 'bin') : null,
  ].filter(Boolean);
  const gitRuntimeDir = candidates.find(candidate => fs.existsSync(candidate)) || null;
  if (!gitRuntimeDir) return null;
  const pathKey = Object.keys(childEnv).find(key => key.toLowerCase() === 'path') || 'Path';
  const currentPath = childEnv[pathKey] || '';
  const normalized = path.resolve(gitRuntimeDir).toLowerCase();
  const present = currentPath.split(path.delimiter)
    .map(entry => entry.replace(/^"|"$/g, ''))
    .some(entry => entry && path.resolve(entry).toLowerCase() === normalized);
  if (!present) childEnv[pathKey] = `${gitRuntimeDir}${path.delimiter}${currentPath}`;
  return gitRuntimeDir;
}

function resolveAnalyzeArgs(repoRoot, request, p) {
  if (Array.isArray(request.explicitArgs)) return ['analyze', ...request.explicitArgs.map(String)];
  if (!fs.existsSync(p.runnerPath) || !fs.existsSync(p.metadataPath)) return null;
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(p.metadataPath, 'utf8'));
  } catch (error) {
    appendLog(p.logPath, `${request.eventName}: metadata unreadable: ${error.message}`);
    return null;
  }
  const args = ['analyze', '--index-only'];
  if (metadata.pdg) args.push('--pdg');
  if (Number.isFinite(metadata.stats?.embeddings) && metadata.stats.embeddings > 0) {
    args.push('--embeddings', '0');
    if (process.platform === 'win32') args.push('--embedding-device', 'dml');
  }
  return args;
}

function runOne(repoRoot, request, p) {
  const args = resolveAnalyzeArgs(repoRoot, request, p);
  if (!args) {
    appendLog(p.logPath, `${request.eventName}: skipped refresh (index bootstrap is not available from this hook event)`);
    return;
  }
  const childEnv = { ...process.env, GITNEXUS_AUTO_INDEX_EVENT: request.eventName };
  const identityCacheDir = installAnalyzerIdentityCache(childEnv);
  const bufferPoolSize = installAnalyzeResourceDefaults(childEnv, repoRoot);
  const gitRuntimeDir = installGitRuntime(childEnv);
  const useLocalRunner = fs.existsSync(p.runnerPath);
  const command = useLocalRunner ? process.execPath : (process.platform === 'win32' ? 'gitnexus.cmd' : 'gitnexus');
  const childArgs = useLocalRunner ? [p.runnerPath, ...args] : args;
  appendLog(
    p.logPath,
    `${request.eventName}: run ${childArgs.slice(useLocalRunner ? 1 : 0).join(' ')}` +
      `${gitRuntimeDir ? ` git-runtime=${gitRuntimeDir}` : ''}` +
      ` identity-cache=${identityCacheDir}` +
      ` buffer-pool=${bufferPoolSize}` +
      ` max-db-size=${childEnv.GITNEXUS_LBUG_MAX_DB_SIZE || 'upstream-default'}`,
  );
  const logFd = fs.openSync(p.logPath, 'a');
  try {
    const result = spawnSync(command, childArgs, {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: childEnv,
      shell: !useLocalRunner && process.platform === 'win32',
    });
    appendLog(p.logPath, `${request.eventName}: finished status=${result.status ?? 'null'}${result.error ? ` error=${result.error.message}` : ''}`);
  } finally {
    fs.closeSync(logFd);
  }
}

function acquireWorker(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const live = readLiveWorker(lockPath);
      if (live) return false;
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
  return false;
}

function worker(repoRoot) {
  const p = pathsFor(repoRoot);
  fs.mkdirSync(p.stateDir, { recursive: true });
  if (!acquireWorker(p.lockPath)) return;
  try {
    while (true) {
      let request = null;
      try {
        request = JSON.parse(fs.readFileSync(p.pendingPath, 'utf8'));
        fs.unlinkSync(p.pendingPath);
      } catch {}
      if (request) {
        try { runOne(repoRoot, request, p); }
        catch (error) { appendLog(p.logPath, `${request.eventName}: refresh failed: ${error.message}`); }
        continue;
      }

      try { fs.unlinkSync(p.lockPath); } catch {}
      if (!fs.existsSync(p.pendingPath)) return;
      if (!acquireWorker(p.lockPath)) return;
    }
  } finally {
    try {
      const live = readLiveWorker(p.lockPath);
      if (!live || live.pid === process.pid) fs.unlinkSync(p.lockPath);
    } catch {}
  }
}

function requestRefresh(repoRoot, eventName, explicitArgs) {
  const p = pathsFor(repoRoot);
  fs.mkdirSync(p.stateDir, { recursive: true });
  const request = { eventName, explicitArgs, requestedAt: new Date().toISOString() };
  writePending(p.pendingPath, request);

  const existing = readLiveWorker(p.lockPath);
  if (existing) {
    process.stdout.write(JSON.stringify({ status: 'queued', pid: existing.pid, logPath: p.logPath }));
    return;
  }

  const child = spawn(process.execPath, [__filename, '--worker', repoRoot], {
    cwd: repoRoot,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  process.stdout.write(JSON.stringify({ status: 'spawned', pid: child.pid, logPath: p.logPath }));
}

if (process.argv[2] === '--worker') {
  const repoRoot = process.argv[3] ? path.resolve(process.argv[3]) : null;
  if (repoRoot) worker(repoRoot);
  process.exit(0);
}

const repoRoot = process.argv[2] ? path.resolve(process.argv[2]) : null;
const eventName = process.argv[3] || 'git-hook';
let explicitArgs = null;
if (process.argv[4]) {
  try {
    const value = JSON.parse(process.argv[4]);
    if (Array.isArray(value)) explicitArgs = value.map(String);
  } catch {}
}
if (repoRoot) requestRefresh(repoRoot, eventName, explicitArgs);
