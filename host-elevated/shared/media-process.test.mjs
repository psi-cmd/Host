import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runHostEdit } from "#host/runtime.mjs";
import { createMediaProcessPool } from "./media-process.mjs";
import { resolveAudioProfile } from "./audio-profile.mjs";

const fixture = new URL("./test-fixtures/media-process-worker.mjs", import.meta.url);

function hasExited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}

test("a blocked media process is killed while Host and a second process stay responsive", { timeout: 10_000 }, async (t) => {
  const pool = createMediaProcessPool({ entry: fixture });
  t.after(() => pool.close());
  const bytes = Uint8Array.of(0, 1, 253, 255);
  const { pid: stalledPid } = await pool.run("echo", bytes);
  const blocked = assert.rejects(pool.run("spin", null, { timeoutMs: 1200 }), {
    code: "HOST_MEDIA_TIMEOUT", details: { operation: "spin", timeoutMs: 1200, queued: false },
  });
  const [apply, available] = await Promise.all([
    runHostEdit("return 42;"),
    pool.run("echo", bytes),
  ]);
  assert.equal(apply.value, 42);
  assert.notEqual(available.pid, stalledPid);
  assert.deepEqual(available.bytes, bytes);
  await blocked;
  for (let attempt = 0; attempt < 50 && !hasExited(stalledPid); attempt += 1) await delay(20);
  assert.equal(hasExited(stalledPid), true);
  assert.equal((await pool.run("echo", bytes)).pid, available.pid);
});

test("a queued timeout leaves the busy slot alone and an exited process is replaced", { timeout: 10_000 }, async (t) => {
  const pool = createMediaProcessPool({ entry: fixture, size: 1 });
  t.after(() => pool.close());
  const { pid } = await pool.run("echo", null);
  const blocked = assert.rejects(pool.run("spin", null, { timeoutMs: 1200 }), { code: "HOST_MEDIA_TIMEOUT" });
  await assert.rejects(pool.run("echo", null, { timeoutMs: 80 }), { details: { operation: "echo", timeoutMs: 80, queued: true } });
  assert.equal(hasExited(pid), false);
  const recovery = pool.run("echo", null);
  await blocked;
  const { pid: replacement } = await recovery;
  assert.equal(hasExited(pid), true);
  assert.notEqual(pid, replacement);
  await assert.rejects(pool.run("exit", null), { code: "HOST_MEDIA_WORKER_FAILED" });
  assert.notEqual((await pool.run("echo", null)).pid, replacement);
});

function silenceWav() {
  const bytes = Buffer.alloc(44 + 16_000 * 2);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24);
  bytes.writeUInt32LE(32_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

test("the real media process transcodes both in-memory and DASH range inputs", { timeout: 15_000 }, async (t) => {
  const bytes = silenceWav();
  const ranges = [];
  const server = createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || "");
    if (!range) { res.writeHead(400).end(); return; }
    const start = Number(range[1]);
    const end = Number(range[2]);
    ranges.push([start, end]);
    res.writeHead(206, { "content-range": "bytes " + start + "-" + end + "/" + bytes.length });
    res.end(bytes.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const pool = createMediaProcessPool({ size: 1 });
  t.after(async () => {
    await pool.close();
    await new Promise(resolve => server.close(resolve));
  });
  const opts = { profile: resolveAudioProfile(), startSeconds: 0.25, endSeconds: 0.75, label: "test WAV" };
  const fromBuffer = await pool.run("audio", { ...opts, source: { bytes } });
  const fromRanges = await pool.run("audio", {
    ...opts, source: { track: { baseUrl: "http://127.0.0.1:" + server.address().port + "/media" } },
  });
  const wav = Buffer.from(fromBuffer);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 32_000);
  assert.equal(wav.readUInt32LE(40), 32_000);
  assert.deepEqual(Buffer.from(fromRanges), wav);
  assert.deepEqual(ranges[0], [0, 0]);
});
