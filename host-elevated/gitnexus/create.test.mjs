import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import createGitNexus, { GitNexusBackendClient } from './create.mjs';
import { missingRequirement } from "#host/testing/requirements.mjs";

test("a missing GitNexus CLI identifies the environment that needs installation", async () => {
  const host = {
    ns: {},
    profiles: { list: () => [{ on: "wsl-ubuntu", distro: "Ubuntu" }] },
    run: async ({ on }) => on === "wsl-ubuntu"
      ? { status: 127, stderr: "gitnexus: command not found" }
      : { status: 0, stdout: "[]" },
  };
  const gitnexus = await createGitNexus({ host });
  await assert.rejects(gitnexus.list(), {
    code: "GITNEXUS_CLI_UNAVAILABLE", on: "wsl-ubuntu", status: 127,
    message: /wsl-ubuntu.*npm install -g gitnexus.*command not found/,
  });
});

function mockHost({ status = { schemaVersion: 1, status: 'up-to-date' }, codingStatus = status, statusError = null, codingStatusError = null, metadataPresent = true, metadata = { pdg: true, stats: { embeddings: 1 } }, gitHead = 'head', gitDirty = ' M file.js', cliVersion = '1.6.11', workerAlive = true, repoRoot = null, hooksDir = null, queryResult = { definitions: [] }, sourceFiles = {}, npmRootFailures = 0 } = {}) {
  const calls = [];
  const backendCalls = [];
  const files = new Map(Object.entries(sourceFiles));
  const backendFactory = async ({ on, cwd, packageRoot }) => ({
    async call(method, params, timeoutMs) {
      backendCalls.push({ on, cwd, packageRoot, method, params, timeoutMs });
      if (method === 'query') return structuredClone(queryResult);
      if (method === 'context') return { symbol: { name: params.name }, incoming: {}, outgoing: {}, processes: [] };
      if (method === 'impact') return { target: { name: params.target }, impactedCount: 0, direction: params.direction };
      if (method === 'trace') return { status: 'no_path', hops: [] };
      if (method === 'cypher') return { markdown: '| n |\n| --- |\n| 1 |', row_count: 1 };
      if (method === 'detect_changes') return { changed_symbols: [], affected_processes: [] };
      if (method === 'check') return { status: 'ok', cycleCount: 0, cycles: [] };
      throw new Error('unexpected backend method: ' + method);
    },
  });
  const host = {
    profiles: { list: () => [{ on: 'windows-bash' }, { on: 'wsl-ubuntu', distro: 'Ubuntu' }, { on: 'wsl-debian', distro: 'Debian' }] },
    ns: {},
    async read(_profile, filePath, opts = {}) {
      if (files.has(filePath)) {
        const text = files.get(filePath);
        if (opts.startLine !== undefined || opts.endLine !== undefined) {
          const lines = text.split(/(?<=\n)/);
          const start = Math.max(1, opts.startLine || 1);
          const end = Math.min(lines.length, opts.endLine || lines.length);
          return { text: lines.slice(start - 1, end).join('') };
        }
        return { text };
      }
      if (metadataPresent && filePath.endsWith('/.gitnexus/gitnexus.json')) return { text: JSON.stringify(metadata) };
      throw new Error(`missing ${filePath}`);
    },
    async write(_profile, filePath, text) {
      files.set(filePath, text);
      return { path: filePath, bytes: text.length };
    },
    async run(profile, line) {
      calls.push({ profile, line });
      if (line.includes('process.kill(Number(process.argv[1])')) return { status: 0, stdout: workerAlive ? 'alive' : 'dead', stderr: '' };
      if (line.includes("'npm' 'root' '-g'")) {
        if (npmRootFailures-- > 0) return { status: null, stdout: '', stderr: '', error: { message: 'Command timed out after 2500ms' } };
        return { status: 0, stdout: 'C:/mock/npm/node_modules', stderr: '' };
      }
      if (line.includes('gitnexus-host-coding-status')) {
        if (codingStatusError) return { status: null, stdout: '', stderr: '', error: { message: codingStatusError } };
        return { status: 0, stdout: JSON.stringify(codingStatus), stderr: '' };
      }
      if (line.includes("'gitnexus' 'status' '--json'")) {
        if (statusError) return { status: null, stdout: '', stderr: '', error: { message: statusError } };
        return { status: 0, stdout: JSON.stringify(status), stderr: '' };
      }
      if (line.includes("'git' 'rev-parse' 'HEAD'")) return { status: 0, stdout: gitHead, stderr: '' };
      if (line.includes("'git' 'status' '--porcelain=v1' '--untracked-files=normal'")) return { status: 0, stdout: gitDirty, stderr: '' };
      if (line.includes("'gitnexus' '--version'")) return { status: 0, stdout: cliVersion, stderr: '' };
      if (line.includes("'git' 'rev-parse' '--show-toplevel'")) {
        return { status: 0, stdout: repoRoot || profile.cwd, stderr: '' };
      }
      if (line.includes("'git' 'rev-parse' '--path-format=absolute' '--git-path' 'hooks'")) {
        return { status: 0, stdout: hooksDir || `${profile.cwd}/.git/hooks`, stderr: '' };
      }
      if (line.includes("'git' 'rev-parse' '--path-format=absolute' '--git-path' 'info/exclude'")) {
        return { status: 0, stdout: `${profile.cwd}/.git/info/exclude`, stderr: '' };
      }
      if (line.includes("'chmod' '+x'")) {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (line.includes("'node'") && line.includes('gitnexus-auto-index.cjs')) {
        return {
          status: 0,
          stdout: JSON.stringify({ status: 'spawned', pid: 12345, logPath: `${profile.cwd}/.gitnexus/auto-index.log` }),
          stderr: '',
        };
      }
      if (line.includes("'gitnexus' 'query'")) {
        return { status: 0, stdout: JSON.stringify({ definitions: [] }), stderr: '' };
      }
      throw new Error(`unexpected command: ${line.slice(0, 200)}`);
    },
  };
  Object.defineProperty(host, '__gitnexusBackendFactory', { value: backendFactory });
  return { host, calls, files, backendFactory, backendCalls };
}

function fakeBackendChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kills = 0;
  child.kill = () => { child.kills += 1; child.emit('exit', null, 'SIGTERM'); return true; };
  child.send = row => child.stdout.write('@@GITNEXUS_HOST@@' + JSON.stringify(row) + '\n');
  return child;
}

test('serialized GitNexus queries start execution deadlines after dequeuing', async () => {
  const child = fakeBackendChild();
  const client = new GitNexusBackendClient(child, 'test', () => {});
  child.send({ type: 'ready' });
  const first = client.call('first', {}, 100);
  const second = client.call('second', {}, 100);
  await new Promise(resolve => setImmediate(resolve));
  child.send({ type: 'started', id: 1 });
  await new Promise(resolve => setTimeout(resolve, 70));
  child.send({ type: 'result', id: 1, ok: true, result: 'first-ok' });
  await new Promise(resolve => setTimeout(resolve, 70));
  child.send({ type: 'started', id: 2 });
  await new Promise(resolve => setTimeout(resolve, 20));
  child.send({ type: 'result', id: 2, ok: true, result: 'second-ok' });
  assert.deepEqual(await Promise.all([first, second]), ['first-ok', 'second-ok']);
  assert.equal(child.kills, 0);
  assert.equal(client.pending.size, 0);
});

test('timed-out execution retires its backend and rejects queued calls', async () => {
  const child = fakeBackendChild();
  const drops = [];
  const client = new GitNexusBackendClient(child, 'test', (...args) => drops.push(args));
  child.send({ type: 'ready' });
  const running = client.call('slow', {}, 35);
  const queued = client.call('following', {}, 35);
  await new Promise(resolve => setImmediate(resolve));
  child.send({ type: 'started', id: 1 });
  const results = await Promise.allSettled([running, queued]);
  assert.ok(results.every(r => r.status === 'rejected'));
  assert.match(results[0].reason.message, /execution timed out after 35ms: slow/);
  assert.equal(child.kills, 1);
  assert.equal(drops.length, 1);
  assert.equal(client.closed, true);
  assert.equal(client.pending.size, 0);
});

test('GitNexus query passes bounded timeout overrides through deadline pause', async () => {
  const { host, backendCalls } = mockHost();
  let pauses = 0;
  const background = { deadline: { runPaused: async fn => { pauses += 1; return fn(); } } };
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory, background });
  await g.query('default', { repo: 'C:/repo/atlas' });
  await g.query('custom', { repo: 'C:/repo/atlas', timeoutMs: 90000 });
  assert.deepEqual(backendCalls.map(call => call.timeoutMs), [60000, 90000]);
  assert.equal(pauses, 2);
  await assert.rejects(g.query('invalid', { repo: 'C:/repo/atlas', timeoutMs: -1 }), /positive integer/);
});

test('Windows repository paths route query directly to a persistent windows backend', async () => {
  const { host, calls, backendCalls } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  await g.query('runD2', { repo: 'C:/repo/atlas' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].line, /'npm' 'root' '-g'/);
  assert.equal(backendCalls.length, 1);
  assert.equal(backendCalls[0].on, 'windows-bash');
  assert.equal(backendCalls[0].cwd, 'C:/repo/atlas');
  assert.equal(backendCalls[0].method, 'query');
  assert.equal(backendCalls[0].params.repo, 'C:/repo/atlas');
});

test('Windows repo binding discovers an existing Git root and exclude path without spawning Git', { skip: process.platform !== 'win32' }, async t => {
  const scratchRoot = fileURLToPath(new URL('../../.scratch/', import.meta.url));
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(path.join(scratchRoot, 'gitnexus-fast-bind-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
  mkdirSync(path.join(root, 'src'));
  const { host, calls } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const repo = g.repo(path.join(root, 'src'));
  await repo.query('fast root');
  assert.equal(repo.repository, root.replaceAll('\\', '/'));
  assert.ok(repo.localState.ignoredVia.endsWith('/.git/info/exclude'));
  assert.equal(calls.filter(call => call.line.includes("'git' 'rev-parse'")).length, 0);
});

test('Windows worktree binding honors gitdir and commondir indirection', { skip: process.platform !== 'win32' }, async t => {
  const scratchRoot = fileURLToPath(new URL('../../.scratch/', import.meta.url));
  mkdirSync(scratchRoot, { recursive: true });
  const base = mkdtempSync(path.join(scratchRoot, 'gitnexus-worktree-bind-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const worktree = path.join(base, 'worktree');
  const common = path.join(base, 'common', '.git');
  const gitDir = path.join(common, 'worktrees', 'branch');
  mkdirSync(worktree);
  mkdirSync(path.join(common, 'info'), { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(path.join(worktree, '.git'), 'gitdir: ../common/.git/worktrees/branch\n');
  writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  const { host, calls } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const repo = g.repo(worktree);
  await repo.query('worktree');
  assert.equal(repo.repository, worktree.replaceAll('\\', '/'));
  assert.equal(repo.localState.ignoredVia, path.join(common, 'info', 'exclude').replaceAll('\\', '/'));
  assert.equal(calls.filter(call => call.line.includes("'git' 'rev-parse'")).length, 0);
});

test('GitNexus package location retries a transient npm startup timeout', async () => {
  const { host, calls, backendCalls } = mockHost({ npmRootFailures: 1 });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  await assert.rejects(g.query('first', { repo: 'C:/repo/atlas' }), /timed out/);
  await g.query('second', { repo: 'C:/repo/atlas' });
  const lookups = calls.filter(call => call.line.includes("'npm' 'root' '-g'"));
  assert.equal(lookups.length, 2);
  assert.ok(lookups.every(call => call.profile.timeoutMs === 10000));
  assert.equal(backendCalls.length, 1);
});

test('GitNexus package location recovers a rejected promise retained by an older factory', async () => {
  const { host, calls } = mockHost();
  const stale = Promise.reject(new Error('Command timed out after 2500ms'));
  stale.catch(() => {});
  host.ns.gitnexusPackageRootPromises = new Map([['windows-bash', stale]]);
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  await g.query('recovered', { repo: 'C:/repo/atlas' });
  assert.equal(calls.filter(call => call.line.includes("'npm' 'root' '-g'")).length, 1);
  assert.equal(await host.ns.gitnexusPackageRootPromises.get('windows-bash'), 'C:/mock/npm/node_modules/gitnexus');
});

test('repo(path) synchronously returns a lazy repository-bound facade whose graph calls stay on that repo', async () => {
  const { host, calls, files, backendCalls } = mockHost({ repoRoot: 'C:/repo/atlas' });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const repo = g.repo('C:/repo/atlas/src/components');
  assert.equal(calls.length, 0, 'repo(path) itself must not perform I/O');
  assert.equal(typeof repo.then, 'undefined');
  assert.equal(typeof repo.query, 'function');
  assert.equal(repo.requestedPath, 'C:/repo/atlas/src/components');
  assert.equal(repo.repository, 'C:/repo/atlas/src/components');
  assert.equal(repo.localState, null);
  await repo.query('runD2');
  assert.equal(repo.repository, 'C:/repo/atlas');
  assert.equal(repo.profile, 'windows-bash');
  assert.equal(repo.localState.status, 'installed');
  assert.match(files.get('C:/repo/atlas/.git/info/exclude'), /gitnexus-host-local-state/);
  assert.match(files.get('C:/repo/atlas/.git/info/exclude'), /\/\.gitnexus\//);
  const queryCall = backendCalls.find(call => call.method === 'query');
  assert.ok(queryCall);
  assert.equal(queryCall.cwd, 'C:/repo/atlas');
  assert.equal(queryCall.params.repo, 'C:/repo/atlas');
});

test('repo-bound graph calls reject repo/cwd overrides', async () => {
  const { host } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const repo = g.repo('C:/repo/atlas');
  assert.throws(() => repo.query('runD2', { repo: 'other' }), /does not allow repo\/cwd overrides/);
  assert.throws(() => repo.context('runD2', { cwd: 'C:/repo/other' }), /does not allow repo\/cwd overrides/);
});

test('query attaches bounded source content by default and preserves locator/full-content escape hatches', async () => {
  const queryResult = {
    definitions: [
      { id: 'a', name: 'alpha', filePath: 'src/a.js', startLine: 3, endLine: 5 },
      { id: 'b', name: 'beta', filePath: 'src/a.js', startLine: 8, endLine: 9 },
      { id: 'file', name: 'a.js', filePath: 'src/a.js' },
    ],
    processes: [],
  };
  const source = Array.from({ length: 20 }, (_, i) => `L${i + 1}\n`).join('');
  const { host, backendCalls } = mockHost({
    repoRoot: 'C:/repo/atlas',
    queryResult,
    sourceFiles: { 'C:/repo/atlas/src/a.js': source },
  });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const repo = g.repo('C:/repo/atlas');

  const bounded = await repo.query('alpha beta');
  assert.match(bounded.definitions[0].content, /L3/);
  assert.match(bounded.definitions[1].content, /L8/);
  assert.equal(bounded.definitions[2].content, undefined);
  assert.equal(bounded.contentProjection.mode, 'bounded-source');
  assert.equal(bounded.contentProjection.definitions, 2);
  assert.equal(backendCalls.at(-1).params.include_content, false);

  const locator = await repo.query('alpha beta', { content: false });
  assert.equal(locator.definitions[0].content, undefined);
  assert.equal(locator.contentProjection, undefined);
  assert.equal(backendCalls.at(-1).params.include_content, false);

  await repo.query('alpha beta', { content: true });
  assert.equal(backendCalls.at(-1).params.include_content, true);
});

test('legacy await on repo(path) is harmless and does not make repository construction asynchronous', async () => {
  const { host, calls } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const direct = g.repo('C:/repo/atlas');
  const awaited = await direct;
  assert.equal(awaited, direct);
  assert.equal(typeof awaited.then, 'undefined');
  assert.equal(typeof awaited.query, 'function');
  assert.equal(calls.length, 0, 'awaiting the plain facade must not trigger repository I/O');
});

test('unbound graph calls require an explicit target instead of falling back to a default cwd', async () => {
  const { host } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  await assert.rejects(() => g.query('runD2'), /repository is not bound/);
  await assert.rejects(() => g.status(), /requires an explicit repository path/);
});

test('repo status skips exact analyzer provenance while verifyStatus preserves the upstream proof', async () => {
  const codingStatus = {
    schemaVersion: 1,
    repository: 'C:/repo/atlas',
    status: 'up-to-date',
    index: { provenanceStatus: 'not-checked', incompleteReasons: [] },
    contentDrift: { status: 'current', coveredFiles: 12 },
  };
  const verified = { schemaVersion: 1, repository: 'C:/repo/atlas', status: 'up-to-date', index: { runnerIdentityStatus: 'current' } };
  const { host, calls } = mockHost({ repoRoot: 'C:/repo/atlas', codingStatus, status: verified });
  let paused = 0;
  const background = { deadline: { runPaused: async fn => { paused += 1; return fn(); } } };
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory, background });
  const repo = g.repo('C:/repo/atlas');
  assert.deepEqual(await repo.status(), codingStatus);
  assert.equal(paused, 1);
  assert.equal(calls.find(call => call.line.includes('gitnexus-host-coding-status')).profile.timeoutMs, 60000);
  assert.equal(calls.some(call => call.line.includes("'gitnexus' 'status' '--json'")), false);
  assert.deepEqual(await repo.verifyStatus(), verified);
  assert.equal(calls.some(call => call.line.includes("'gitnexus' 'status' '--json'")), true);
});

test('skill is a Host tool-selection guide rather than an upstream GitNexus workflow trigger', async () => {
  const { host } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const skill = await g.skill();
  assert.match(skill.purpose, /persistent GitNexus analysis environment/);
  assert.ok(skill.quickStart.some(x => /host\.ns\.repo/.test(x) && /\.repo\(path\)/.test(x) && /no await/.test(x)));
  assert.ok(skill.admittedRepoUse.some(x => /Do not follow a successful structural query with rg/.test(x)));
  assert.ok(skill.admission.some(x => /sustained work/.test(x)));
  assert.ok(skill.doNotAdmit.some(x => /one ordinary debugging question/.test(x)));
  assert.match(skill.maintenance, /full analysis environment/);
  await assert.rejects(() => g.skill('gitnexus-debugging'), /examples, not Host skills/);
});

test('analyze returns ready and ensures hook without starting refresh when index is current', async () => {
  const { host, calls, files } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'ready');
  assert.equal(result.index.state, 'up-to-date');
  assert.equal(result.hook.status, 'installed');
  assert.equal(result.refresh, null);
  const statusCall = calls.find(call => call.line.includes('gitnexus-host-coding-status'));
  assert.equal(statusCall.profile.timeoutMs, 60000);
  assert.equal(calls.some(call => call.line.includes("'gitnexus' 'status' '--json'")), false);
  assert.equal(calls.find(call => call.line.includes("'git' 'rev-parse' 'HEAD'")).profile.timeoutMs, 2500);
  assert.equal(calls.some(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs')), false);
  assert.match(files.get('C:/repo/atlas/.git/hooks/post-commit'), /gitnexus-host-auto-index/);
  assert.match(files.get('C:/repo/atlas/.git/hooks/post-merge'), /gitnexus-host-auto-index/);
});

test('analyze uses metadata fast-path for a clean current index', async () => {
  const metadata = {
    lastCommit: 'abc123',
    runnerIdentity: { cliVersion: '1.6.11' },
    scopeExtractionReceipt: 1,
    pdg: true,
    stats: { embeddings: 1 },
  };
  const { host, calls } = mockHost({ metadata, gitHead: 'abc123', gitDirty: '', cliVersion: '1.6.11' });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'ready');
  assert.equal(result.index.detail.source, 'metadata-fast-path');
  assert.equal(calls.some(call => call.line.includes("'gitnexus' 'status' '--json'")), false);
});

test('analyze starts detached refresh when index is missing', async () => {
  const { host, calls } = mockHost({ status: { schemaVersion: 1, repository: 'C:/repo/atlas', error: 'not-indexed' }, metadataPresent: false });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'rebuilding');
  assert.equal(result.index.state, 'missing');
  assert.equal(result.refresh.status, 'spawned');
  assert.equal(result.files.localState.path, '.gitnexus/');
  assert.equal(result.files.contextFiles.mode, 'not-generated');
  const refreshCall = calls.find(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs'));
  assert.ok(refreshCall);
  assert.equal(refreshCall.profile.timeoutMs, 8000);
});

test('analyze skips status probing while its detached refresh worker is present', async () => {
  const { host, calls, files } = mockHost();
  files.set('C:/repo/atlas/.gitnexus/auto-index.worker.json', '{\"pid\":12345}');
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'rebuilding');
  assert.equal(result.index.state, 'rebuilding');
  assert.equal(calls.some(call => call.line.includes("'gitnexus' 'status' '--json'")), false);
  assert.equal(result.refresh.status, 'running');
  assert.equal(result.refresh.pid, 12345);
  assert.equal(calls.some(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs')), false);
});

test('default analyze does not queue a redundant follow-up during initial bootstrap', async () => {
  const { host, calls, files } = mockHost({ metadataPresent: false });
  files.set('C:/repo/atlas/.gitnexus/auto-index.worker.json', '{\"pid\":12345}');
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'rebuilding');
  assert.equal(result.refresh.status, 'running');
  assert.equal(result.refresh.pid, 12345);
  assert.equal(calls.some(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs')), false);
});

test('analyze treats a bounded coding-status failure as unknown without starting an expensive rebuild', async () => {
  const { host, calls } = mockHost({ codingStatusError: 'Command timed out after 8000ms' });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('/home/me/repo');
  assert.equal(result.status, 'unknown');
  assert.equal(result.index.state, 'unknown');
  assert.match(result.index.statusError, /8000ms/);
  assert.equal(result.refresh, null);
  assert.equal(calls.some(call => call.line.includes("'gitnexus' 'status' '--json'")), false);
  assert.equal(calls.some(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs')), false);
});

test('installHook preserves existing commit and merge hooks before a trailing shell exit 0', async () => {
  const { host, files } = mockHost();
  files.set('C:/repo/atlas/.git/hooks/post-commit', '#!/bin/sh\necho existing\nexit 0\n');
  files.set('C:/repo/atlas/.git/hooks/post-merge', '#!/bin/sh\necho existing-merge\nexit 0\n');
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.installHook('C:/repo/atlas');
  assert.equal(result.status, 'installed');
  const hook = files.get('C:/repo/atlas/.git/hooks/post-commit');
  const marker = hook.indexOf('# gitnexus-host-auto-index');
  const exit = hook.lastIndexOf('exit 0');
  assert.ok(marker > 0);
  assert.ok(marker < exit);
  assert.match(hook, /echo existing/);
  const mergeHook = files.get('C:/repo/atlas/.git/hooks/post-merge');
  assert.match(mergeHook, /echo existing-merge/);
  assert.ok(mergeHook.indexOf('# gitnexus-host-auto-index') < mergeHook.lastIndexOf('exit 0'));
  const helper = files.get('C:/repo/atlas/.git/hooks/gitnexus-auto-index.cjs');
  assert.match(helper, /GITNEXUS_ANALYZER_IDENTITY_CACHE_DIR/);
  assert.match(helper, /GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS/);
  assert.match(helper, /GITNEXUS_LBUG_BUFFER_POOL_SIZE/);
  assert.ok(helper.includes('4 * 1024 * 1024 * 1024'));
  assert.match(helper, /auto-index-config\.json/);
  assert.match(helper, /GITNEXUS_LBUG_MAX_DB_SIZE/);
  assert.match(helper, /Number\.isSafeInteger\(bytes\)/);
  assert.match(helper, /--embedding-device', 'dml/);
  assert.match(hook, /git rev-parse --path-format=absolute --git-path hooks/);
});

test('installHook upgrades legacy dirname helper lines without deleting forwarding code', async () => {
  const hooksDir = 'C:/repo/atlas/.scratch/custom hooks';
  const { host, files, calls } = mockHost({ hooksDir });
  const legacy = '#!/bin/sh\n' +
    'if [ -f ../.git/hooks/post-commit ]; then\n  exec ../.git/hooks/post-commit "$@"\nfi\n' +
    '# gitnexus-host-auto-index\n' +
    'repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0\n' +
    'node "$(dirname "$0")/gitnexus-auto-index.cjs" "$repo_root" "${0##*/}" >/dev/null 2>&1 || true\nexit 0\n';
  files.set(`${hooksDir}/post-commit`, legacy);
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const first = await g.installHook('C:/repo/atlas');
  assert.equal(first.status, 'installed');
  assert.equal(calls.find(call => call.line.includes("'git' 'rev-parse' '--show-toplevel'")).profile.timeoutMs, 8000);
  const upgraded = files.get(`${hooksDir}/post-commit`);
  assert.match(upgraded, /exec \.\.\/\.git\/hooks\/post-commit/);
  assert.match(upgraded, /git rev-parse --path-format=absolute --git-path hooks/);
  assert.doesNotMatch(upgraded, /dirname "\$0"\)\/gitnexus-auto-index/);
  const second = await g.installHook('C:/repo/atlas');
  assert.equal(second.status, 'present');
});

test('installHook upgrades a commit-only installation in a custom hooksPath and is idempotent', async () => {
  const hooksDir = 'C:/repo/atlas/.scratch/custom hooks';
  const existing = '#!/bin/sh\n# gitnexus-host-auto-index\nnode existing-helper.cjs\n';
  const { host, files, calls } = mockHost({ hooksDir });
  files.set(`${hooksDir}/post-commit`, existing);
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  assert.equal((await g.installHook('C:/repo/atlas')).status, 'installed');
  assert.equal(files.get(`${hooksDir}/post-commit`), existing);
  assert.match(files.get(`${hooksDir}/post-merge`), /gitnexus-host-auto-index/);
  const snapshot = new Map(files);
  const second = await g.installHook('C:/repo/atlas');
  assert.equal(second.status, 'present');
  assert.equal(second.helperUpdated, false);
  assert.deepEqual(files, snapshot);
  const chmod = calls.find(call => call.line.includes("'chmod' '+x'"));
  assert.ok(chmod.line.includes(`${hooksDir}/post-commit`));
  assert.ok(chmod.line.includes(`${hooksDir}/post-merge`));
});

for (const event of ['post-commit', 'post-merge']) {
  test(`installHook reports an incompatible ${event} without partially installing hooks`, async () => {
    const { host, files } = mockHost();
    const hookPath = `C:/repo/atlas/.git/hooks/${event}`;
    const existing = '#!/usr/bin/env python3\nprint("keep me")\n';
    files.set(hookPath, existing);
    const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
    const result = await g.installHook('C:/repo/atlas');
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, `existing-${event}-is-not-shell`);
    assert.equal(files.get(hookPath), existing);
    const other = event === 'post-commit' ? 'post-merge' : 'post-commit';
    assert.equal(files.has(`C:/repo/atlas/.git/hooks/${other}`), false);
  });
}

test('installed hooks dispatch direct commits and fast-forward merges to the shared helper', { skip: missingRequirement("git") }, async t => {
  const scratchRoot = fileURLToPath(new URL('../../.scratch/', import.meta.url));
  mkdirSync(scratchRoot, { recursive: true });
  const repoRoot = mkdtempSync(path.join(scratchRoot, 'gitnexus-hooks-'));
  assert.equal(path.dirname(repoRoot), path.resolve(scratchRoot));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const hooksDir = path.join(repoRoot, 'custom hooks');
  mkdirSync(hooksDir);
  const git = (...args) => execFileSync('git', [
    '-c', `core.hooksPath=${hooksDir.replaceAll('\\', '/')}`,
    '-c', 'user.name=Hook Test', '-c', 'user.email=hook-test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args,
  ], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'initial');
  const { host, files } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  await g.installHook('C:/repo/atlas');
  for (const event of ['post-commit', 'post-merge']) {
    writeFileSync(path.join(hooksDir, event), files.get(`C:/repo/atlas/.git/hooks/${event}`), { mode: 0o755 });
  }
  writeFileSync(path.join(hooksDir, 'gitnexus-auto-index.cjs'),
    "require('node:fs').appendFileSync(require('node:path').join(process.argv[2], 'events.log'), JSON.stringify(process.argv.slice(2)) + '\\n');\n");
  git('checkout', '-q', '-b', 'topic');
  git('commit', '-q', '--allow-empty', '-m', 'topic');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--ff-only', 'topic');
  const events = readFileSync(path.join(repoRoot, 'events.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event[1]), ['post-commit', 'post-merge']);
  for (const event of events) assert.equal(path.resolve(event[0]), repoRoot);
});

test('analyze defaults detached builds to index-only with PDG and uncapped embeddings', async () => {
  const { host, calls } = mockHost({ metadataPresent: false });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'rebuilding');
  const refreshCall = calls.find(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs'));
  assert.ok(refreshCall);
  assert.match(refreshCall.line, /--index-only/);
  assert.match(refreshCall.line, /--pdg/);
  assert.match(refreshCall.line, /--embeddings/);
  assert.ok(refreshCall.line.includes('"0"'));
  assert.match(refreshCall.line, /--embedding-device/);
  assert.match(refreshCall.line, /dml/);
});

test('WSL analyze keeps upstream embedding device selection unless explicitly overridden', async () => {
  const { host, calls } = mockHost({ metadataPresent: false });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('/home/me/repo');
  assert.equal(result.status, 'rebuilding');
  const refreshCall = calls.find(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs'));
  assert.ok(refreshCall);
  assert.equal(refreshCall.line.includes('--embedding-device'), false);
});

test('Windows analyze honors an explicit embedding device override', async () => {
  const { host, calls } = mockHost({ metadataPresent: false });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  await g.analyze('C:/repo/atlas', { embeddingDevice: 'cpu' });
  const refreshCall = calls.find(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs'));
  assert.ok(refreshCall);
  assert.match(refreshCall.line, /--embedding-device/);
  assert.match(refreshCall.line, /cpu/);
  assert.equal(refreshCall.line.includes('dml'), false);
});

test('analyze recognizes object-shaped PDG metadata as a completed PDG layer', async () => {
  const metadata = {
    lastCommit: 'abc123',
    runnerIdentity: { cliVersion: '1.6.11' },
    scopeExtractionReceipt: 1,
    pdg: { hasCallSummary: true, reachingDefSolver: 'ssa-sparse-v1' },
    stats: { embeddings: 20844 },
  };
  const { host, calls } = mockHost({ metadata, gitHead: 'abc123', gitDirty: '', cliVersion: '1.6.11' });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'ready');
  assert.equal(result.refresh, null);
  assert.equal(calls.some(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs')), false);
});

test('analyze accepts explicit PDG and embeddings opt-out', async () => {
  const metadata = {
    lastCommit: 'abc123',
    runnerIdentity: { cliVersion: '1.6.11' },
    scopeExtractionReceipt: 1,
  };
  const { host, calls } = mockHost({ metadata, gitHead: 'abc123', gitDirty: '' });
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas', { pdg: false, embeddings: false });
  assert.equal(result.status, 'ready');
  assert.equal(result.refresh, null);
  assert.equal(calls.some(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs')), false);
});


test('analyze ignores a stale detached-worker marker', async () => {
  const metadata = {
    lastCommit: 'abc123',
    runnerIdentity: { cliVersion: '1.6.11' },
    scopeExtractionReceipt: 1,
    pdg: true,
    stats: { embeddings: 1 },
  };
  const { host, files } = mockHost({ metadata, gitHead: 'abc123', gitDirty: '', workerAlive: false });
  files.set('C:/repo/atlas/.gitnexus/auto-index.worker.json', '{"pid":99999}');
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'ready');
  assert.equal(result.index.detail.source, 'metadata-fast-path');
  assert.equal(result.refresh, null);
});

test('the absolute repository path alone decides where GitNexus runs', async () => {
  const { host } = mockHost();
  const g = await createGitNexus({ host, backendFactory: host.__gitnexusBackendFactory });
  assert.equal(g.repo('C:/repo/atlas').profile, 'windows-bash');
  assert.equal(g.repo('/mnt/c/repo/atlas').profile, 'windows-bash', '/mnt/<drive> is the Windows folder');
  assert.equal(g.repo('/home/me/repo').profile, 'wsl-ubuntu', 'POSIX paths use the first (default) WSL distribution');
  const debian = g.repo('\\\\wsl.localhost\\Debian\\home\\me\\repo');
  assert.equal(debian.profile, 'wsl-debian');
  for (const bad of ['repo', 'projects/atlas', './atlas', '']) {
    assert.throws(() => g.repo(bad), bad ? /absolute repository path/ : /non-empty/);
  }
  await assert.rejects(() => g.query('runD2', { repo: 'atlas' }), /absolute repository path/);
  assert.throws(() => g.repo('\\\\wsl$\\Alpine\\src'), /WSL distribution "Alpine" is not installed/);

  host.profiles = { list: () => [{ on: 'windows-bash' }] };
  assert.throws(() => g.repo('/home/me/repo'), /no WSL distribution/);
  assert.equal(g.repo('D:/work').profile, 'windows-bash');
});
