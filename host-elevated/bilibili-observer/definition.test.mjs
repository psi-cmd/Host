import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => fs.readFileSync(path.join(here, name), "utf8");

test("bilibili observer tracked factory is thin and source-relative", () => {
  const meta = JSON.parse(read("meta.json"));
  const doc = read("doc.md");
  const source = read("create.mjs");
  assert.equal(meta.name, "bilibili-observer");
  assert.match(source, /\.\/runtime\.mjs/);
  assert.match(source, /instance=/);
  assert.equal(source.includes("readLocalSecrets"), false);
  assert.equal(source.includes("sourceDir"), false);
  assert.match(source, /\{ host, secrets, cacheDir, background \}/);
  assert.match(source, /createBilibiliCapability\(\{ host, secrets, cacheDir, background,/);
  assert.match(source, /new URL\("\.\/whisper_worker\.py", import\.meta\.url\)/);
  assert.match(doc, /secrets\.env/);
  assert.match(doc, /purpose\?.*startSeconds\?,endSeconds\?/);
  assert.match(doc, /audio\(video/);
});

test("bilibili runtime uses injected cache and exposes one transcript body", () => {
  const runtime = fs.readFileSync(new URL("./runtime.mjs", import.meta.url), "utf8");
  assert.match(runtime, /path\.join\(runtimeCacheDir, "asr-jobs", jobId \+ "\.json"\)/);
  assert.equal(runtime.includes(".cache\", \"host-elevated"), false);
  assert.match(runtime, /transcript: selected\.map/);
  assert.equal(runtime.includes("text: body.map"), false);
  assert.match(runtime, /publicState\.transcript = clipped\.transcript/);
  assert.equal(runtime.includes("host.observe.image"), false);
  assert.equal(runtime.includes("host.observe.audio"), false);
  assert.match(runtime, /jpeg: \"data:image\/jpeg;base64,\"/);
  assert.match(runtime, /transcodeAudioClip\(mediabunny, \{/);
  assert.match(runtime, /clip: new Uint8Array\(audioBuffer\)/);
});

test("forced Whisper dispatch bypasses the Bilibili subtitle API", () => {
  const runtime = read("runtime.mjs");
  const dispatch = runtime.slice(runtime.indexOf("transcript: (video, opts = {})"), runtime.indexOf("frames: (video, times, opts = {})"));
  assert.match(dispatch, /if \(from === "whisper"\) \{[\s\S]*?await baseMeta\(video, opts\)[\s\S]*?return publicTranscriptState\(await startWhisperFallback\(base, opts\), opts\);\s*\}\s*const value = await originalTranscript/);
  assert.match(dispatch, /if \(value.status !== "unavailable"\) return value;/);
  assert.match(dispatch, /if \(from === "original"\) return value;/);
  assert.match(dispatch, /const from = opts.from \?\? "auto"/);
  assert.match(dispatch, /\["auto", "whisper", "original"\]\.includes\(from\)/);
  assert.match(runtime, /publicState.reason = forced \? "whisper_requested" : "no_original_subtitle"/);
  assert.match(read("doc.md"), /from:"whisper" forces local Whisper/);
});

test("Whisper always launches detached and reports persisted progress", () => {
  const runtime = read("runtime.mjs");
  const worker = read("whisper_worker.py");
  const start = runtime.slice(runtime.indexOf("const startWhisperFallback"), runtime.indexOf("metadata: (video, opts"));
  assert.match(start, /\/usr\/bin\/setsid -f/);
  assert.doesNotMatch(start, /maxSyncSeconds|estimate >/);
  assert.match(start, /existing.status === "ok" \|\| existing.status === "processing"/);
  assert.match(runtime, /excluding network download and resource contention/);
  assert.match(start, /background\.apply\.console\(\)\?\.log\(/);
  assert.doesNotMatch(runtime, /publicState\.message\s*=/);
  assert.match(worker, /fcntl\.flock\(lock, fcntl\.LOCK_EX \| fcntl\.LOCK_NB\)/);
  for (const stage of ["downloading", "loading_model", "transcribing"]) assert.ok(worker.includes("progress('" + stage + "'"));
  assert.match(worker, /processedSeconds/);
  assert.doesNotMatch(read("doc.md"), /maxSyncSeconds/);
});
