import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAsrJobs } from "./asr-jobs.mjs";

const base = { bvid: "BVtest", cid: 42, part: 1, duration: 10 };
test("background download hands a complete local file to the adapter; cache partitions languages", async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-asr-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  let downloads = 0, calls = 0, logs = 0;
  const deps = {
    cacheDir,
    log: () => logs++,
    async download(_base, file, progress) {
      downloads++;
      await delay(20);
      fs.writeFileSync(file, "audio");
      progress({ downloadedBytes: 5, totalBytes: 5 });
    },
    async loadAdapter() {
      return { async transcribe(file, { language, onStage, onSegment }) {
        calls++;
        assert.equal(fs.readFileSync(file, "utf8"), "audio");
        onStage("transcribing");
        onSegment({ start: 0, end: 2, text: "hello" });
        return { language: language === "auto" ? "en" : language };
      } };
    },
  };
  const reloaded = await import("./asr-jobs.mjs?different-elevated-instance");
  const first = createAsrJobs(deps), second = reloaded.createAsrJobs(deps);
  assert.equal(first(base, { wait: false }).stage, "starting");
  assert.equal(second(base, { wait: false }).status, "processing");
  const controller = new AbortController();
  const progress = [];
  const cancelled = first(base, {}, { signal: controller.signal, progress() {} });
  const pending = second(base, {}, { signal: new AbortController().signal, progress: p => progress.push(p) });
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  const result = await pending;
  assert.ok(progress.some(p => p.done === 5 && p.total === 5));
  assert.ok(progress.some(p => p.done === 2 && p.total === 10));
  assert.equal(result.status, "ok");
  assert.equal(result.text, "00:00.000 hello");
  assert.equal(result.language, "en");
  assert.equal(result.downloadedBytes, 5);
  assert.equal(downloads, 1);
  assert.equal(calls, 1);
  assert.equal(logs, 1);
  assert.equal(fs.existsSync(path.join(cacheDir, "asr-jobs", result.jobId + ".m4a")), false);
  assert.equal(first(base).status, "ok");
  assert.equal((await first(base, { language: "ja" })).status, "ok");
  assert.equal((await first(base, { language: "ja" })).language, "ja");
  assert.equal(downloads, 2);
});

test("errors remain visible across polls and only explicit retry restarts", async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-asr-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  let attempts = 0;
  const start = createAsrJobs({
    cacheDir,
    async download(_base, file, progress) {
      attempts++;
      progress({ downloadedBytes: 0 });
      if (attempts === 1) throw new Error("CDN failed");
      fs.writeFileSync(file, "audio");
    },
    async loadAdapter() { return { async transcribe() { return { language: "en" }; } }; },
  });
  const error = await start(base);
  assert.equal(error.status, "error");
  assert.equal(error.stage, "downloading");
  assert.equal(error.error, "CDN failed");
  assert.deepEqual(start(base), error);
  assert.equal(attempts, 1);
  assert.equal((await start(base, { retry: true })).status, "ok");
  assert.equal(attempts, 2);
});

test("one production pipeline reports progress in each waiting call's context", async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-asr-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const context = new AsyncLocalStorage();
  const observed = [];
  let downloads = 0;
  const start = createAsrJobs({
    cacheDir,
    async download(_base, file, report) {
      downloads++;
      report({ downloadedBytes: 8, totalBytes: 8 });
      fs.writeFileSync(file, "audio");
    },
    async loadAdapter() { return { async transcribe() { return {}; } }; },
  });
  const read = id => context.run(id, () => start(base, {}, {
    signal: new AbortController().signal,
    progress(event) { if (event.done === 8) observed.push(context.getStore()); },
  }));
  const [a, b] = await Promise.all([read("first"), read("second")]);
  assert.equal(a.status, "ok");
  assert.deepEqual(a, b);
  assert.equal(downloads, 1);
  assert.deepEqual(observed, ["first", "second"]);
});
