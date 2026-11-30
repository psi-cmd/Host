import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAsrJobs } from "./asr-jobs.mjs";

const base = { bvid: "BVtest", cid: 42, part: 1, duration: 10 };
async function settled(start, opts) {
  for (let i = 0; i < 100; i++) {
    const state = start(base, opts);
    if (state.status !== "processing") return state;
    await delay(10);
  }
  throw new Error("job did not settle");
}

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
  assert.equal(first(base).stage, "starting");
  assert.equal(second(base, { language: "auto" }).status, "processing");
  const result = await settled(second);
  assert.equal(result.status, "ok");
  assert.equal(result.text, "00:00.000 hello");
  assert.equal(result.language, "en");
  assert.equal(result.downloadedBytes, 5);
  assert.equal(downloads, 1);
  assert.equal(calls, 1);
  assert.equal(logs, 1);
  assert.equal(fs.existsSync(path.join(cacheDir, "asr-jobs", result.jobId + ".m4a")), false);
  assert.equal(first(base).status, "ok");
  assert.equal(first(base, { language: "ja" }).status, "processing");
  assert.equal((await settled(first, { language: "ja" })).language, "ja");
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
  assert.equal(start(base).status, "processing");
  const error = await settled(start);
  assert.equal(error.status, "error");
  assert.equal(error.stage, "downloading");
  assert.equal(error.error, "CDN failed");
  assert.deepEqual(start(base), error);
  assert.equal(attempts, 1);
  assert.equal(start(base, { retry: true }).status, "processing");
  assert.equal((await settled(start)).status, "ok");
  assert.equal(attempts, 2);
});
