import assert from 'node:assert/strict';
import test from 'node:test';
import createGitNexus from './create.mjs';

function mockHost({ status = { schemaVersion: 1, status: 'up-to-date' }, statusError = null, metadataPresent = true, metadata = { pdg: true, stats: { embeddings: 1 } }, gitHead = 'head', gitDirty = ' M file.js', cliVersion = '1.6.11', workerAlive = true, repoRoot = null } = {}) {
  const calls = [];
  const files = new Map();
  const host = {
    async read(_profile, filePath) {
      if (files.has(filePath)) return { text: files.get(filePath) };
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
        return { status: 0, stdout: `${profile.cwd}/.git/hooks`, stderr: '' };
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
  return { host, calls, files };
}

test('Windows repository paths route query directly to windows-bash', async () => {
  const { host, calls } = mockHost();
  const g = await createGitNexus({ host });
  await g.query('runD2', { repo: 'C:/repo/atlas' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].profile.on, 'windows-bash');
  assert.equal(calls[0].profile.cwd, 'C:/repo/atlas');
});

test('repo(path) returns a repository-bound object whose graph calls stay on that repo', async () => {
  const { host, calls, files } = mockHost({ repoRoot: 'C:/repo/atlas' });
  const g = await createGitNexus({ host });
  const repo = await g.repo('C:/repo/atlas/src/components');
  assert.equal(repo.repository, 'C:/repo/atlas');
  assert.equal(repo.profile, 'windows-bash');
  assert.equal(repo.localState.status, 'installed');
  assert.match(files.get('C:/repo/atlas/.git/info/exclude'), /gitnexus-host-local-state/);
  assert.match(files.get('C:/repo/atlas/.git/info/exclude'), /\/\.gitnexus\//);
  await repo.query('runD2');
  const queryCall = calls.find(call => call.line.includes("'gitnexus' 'query'"));
  assert.ok(queryCall);
  assert.equal(queryCall.profile.cwd, 'C:/repo/atlas');
  assert.match(queryCall.line, /'--repo' 'C:\/repo\/atlas'/);
});

test('repo-bound graph calls reject repo/cwd overrides', async () => {
  const { host } = mockHost();
  const g = await createGitNexus({ host });
  const repo = await g.repo('C:/repo/atlas');
  assert.throws(() => repo.query('runD2', { repo: 'other' }), /does not allow repo\/cwd overrides/);
  assert.throws(() => repo.context('runD2', { cwd: 'C:/repo/other' }), /does not allow repo\/cwd overrides/);
});

test('unbound graph calls require an explicit target instead of falling back to a default cwd', async () => {
  const { host } = mockHost();
  const g = await createGitNexus({ host });
  await assert.rejects(() => g.query('runD2'), /repository is not bound/);
  assert.throws(() => g.status(), /requires an explicit repository path/);
});

test('analyze returns ready and ensures hook without starting refresh when index is current', async () => {
  const { host, calls, files } = mockHost();
  const g = await createGitNexus({ host });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'ready');
  assert.equal(result.index.state, 'up-to-date');
  assert.equal(result.hook.status, 'installed');
  assert.equal(result.refresh, null);
  const statusCall = calls.find(call => call.line.includes("'gitnexus' 'status' '--json'"));
  assert.equal(statusCall.profile.timeoutMs, 6000);
  assert.equal(calls.find(call => call.line.includes("'git' 'rev-parse' 'HEAD'")).profile.timeoutMs, 2500);
  assert.equal(calls.some(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs')), false);
  assert.match(files.get('C:/repo/atlas/.git/hooks/post-commit'), /gitnexus-host-auto-index/);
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
  const g = await createGitNexus({ host });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'ready');
  assert.equal(result.index.detail.source, 'metadata-fast-path');
  assert.equal(calls.some(call => call.line.includes("'gitnexus' 'status' '--json'")), false);
});

test('analyze starts detached refresh when index is missing', async () => {
  const { host, calls } = mockHost({ status: { schemaVersion: 1, repository: 'C:/repo/atlas', error: 'not-indexed' }, metadataPresent: false });
  const g = await createGitNexus({ host });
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
  const g = await createGitNexus({ host });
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
  const g = await createGitNexus({ host });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'rebuilding');
  assert.equal(result.refresh.status, 'running');
  assert.equal(result.refresh.pid, 12345);
  assert.equal(calls.some(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs')), false);
});

test('analyze treats a bounded status failure as rebuild-needed instead of consuming the Host apply budget', async () => {
  const { host } = mockHost({ statusError: 'Command timed out after 6000ms' });
  const g = await createGitNexus({ host });
  const result = await g.analyze('/home/me/repo');
  assert.equal(result.status, 'rebuilding');
  assert.equal(result.index.state, 'unknown');
  assert.match(result.index.statusError, /6000ms/);
  assert.equal(result.refresh.status, 'spawned');
});

test('installHook inserts before a trailing shell exit 0', async () => {
  const { host, files } = mockHost();
  files.set('C:/repo/atlas/.git/hooks/post-commit', '#!/bin/sh\necho existing\nexit 0\n');
  const g = await createGitNexus({ host });
  const result = await g.installHook('C:/repo/atlas');
  assert.equal(result.status, 'installed');
  const hook = files.get('C:/repo/atlas/.git/hooks/post-commit');
  const marker = hook.indexOf('# gitnexus-host-auto-index');
  const exit = hook.lastIndexOf('exit 0');
  assert.ok(marker > 0);
  assert.ok(marker < exit);
  assert.match(hook, /echo existing/);
});

test('analyze defaults detached builds to index-only with PDG and uncapped embeddings', async () => {
  const { host, calls } = mockHost({ metadataPresent: false });
  const g = await createGitNexus({ host });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'rebuilding');
  const refreshCall = calls.find(call => call.line.includes("'node'") && call.line.includes('gitnexus-auto-index.cjs'));
  assert.ok(refreshCall);
  assert.match(refreshCall.line, /--index-only/);
  assert.match(refreshCall.line, /--pdg/);
  assert.match(refreshCall.line, /--embeddings/);
  assert.ok(refreshCall.line.includes('"0"'));
});

test('analyze accepts explicit PDG and embeddings opt-out', async () => {
  const metadata = {
    lastCommit: 'abc123',
    runnerIdentity: { cliVersion: '1.6.11' },
    scopeExtractionReceipt: 1,
  };
  const { host, calls } = mockHost({ metadata, gitHead: 'abc123', gitDirty: '' });
  const g = await createGitNexus({ host });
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
  const g = await createGitNexus({ host });
  const result = await g.analyze('C:/repo/atlas');
  assert.equal(result.status, 'ready');
  assert.equal(result.index.detail.source, 'metadata-fast-path');
  assert.equal(result.refresh, null);
});
