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
  assert.match(source, /createBilibiliCapability\(\{ host, secrets, cacheDir, background \}/);
  assert.doesNotMatch(source, /whisper_worker|workerUrl/);
  assert.equal(source.includes("process.env.BILIBILI_SESSDATA"), false);
  const runtime = read("runtime.mjs");
  assert.match(runtime, /import sharp from "sharp"/);
  assert.match(runtime, /loadedSecrets\.BILIBILI_COOKIE/);
  assert.equal(runtime.includes("helper.mjs"), false);
  assert.match(doc, /secrets\.env/);
  assert.match(doc, /purpose\?.*startSeconds\?,endSeconds\?/);
  assert.match(doc, /audio\(video/);
});

test("bilibili runtime uses injected cache and exposes one transcript body", () => {
  const runtime = fs.readFileSync(new URL("./runtime.mjs", import.meta.url), "utf8");
  assert.match(read("asr-jobs.mjs"), /path\.join\(cacheDir, "asr-jobs"\)/);
  assert.equal(runtime.includes(".cache\", \"host-elevated"), false);
  assert.match(runtime, /transcript: selected\.map/);
  assert.equal(runtime.includes("text: body.map"), false);
  assert.match(runtime, /result\.transcript = clipped\.transcript/);
  assert.equal(runtime.includes("host.observe.image"), false);
  assert.equal(runtime.includes("host.observe.audio"), false);
  assert.match(runtime, /jpeg: \"data:image\/jpeg;base64,\"/);
  assert.match(runtime, /transcodeAudioClip\(mediabunny, \{/);
  assert.match(runtime, /clip: new Uint8Array\(audioBuffer\)/);
});

test("forced Whisper dispatch bypasses the Bilibili subtitle API", () => {
  const runtime = read("runtime.mjs");
  const dispatch = runtime.slice(runtime.indexOf("transcript: (video, opts = {})"), runtime.indexOf("frames: (video, times, opts = {})"));
  assert.match(dispatch, /if \(from === "whisper"\) \{[\s\S]*?await baseMeta\(video, opts\)[\s\S]*?return publicTranscriptState\(await startWhisper\(base, opts\), opts\);\s*\}\s*return originalTranscript/);
  assert.match(dispatch, /const from = opts.from \?\? "original"/);
  assert.match(dispatch, /\["whisper", "original"\]\.includes\(from\)/);
  assert.match(read("asr-jobs.mjs"), /reason: "whisper_requested"/);
  assert.match(read("doc.md"), /For from:"whisper"/);
});

test("Whisper delegates background work and uses the shared DASH reader", () => {
  const runtime = read("runtime.mjs");
  const jobs = read("asr-jobs.mjs");
  assert.match(runtime, /createAsrJobs\(\{/);
  assert.match(runtime, /download: downloadFullAudio/);
  assert.match(runtime, /const track = await resolveAudioTrack\(base.bvid, base.cid, referer\)/);
  assert.match(runtime, /const track = await resolveAudioTrack\(p.bvid, pg.cid, referer\)/);
  assert.match(runtime, /background\.apply\.console\(\)\?\.log/);
  assert.doesNotMatch(runtime, /host\.run\(|wsl-ubuntu|ASR_PY|whisper_worker/);
  assert.match(jobs, /adapter.transcribe\(audio,/);
  assert.match(jobs, /"asr-v3", base.bvid, base.cid, language/);
  assert.match(read("doc.md"), /whisper_adapter_missing/);
  assert.doesNotMatch(read("doc.md"), /maxSyncSeconds/);
});

test("original subtitles support exact and base language selection without ASR fallback", () => {
  const runtime = read("runtime.mjs");
  const source = runtime.slice(runtime.indexOf("async function originalTranscript"), runtime.indexOf("async function grabFrames"));
  assert.match(source, /tracks.find\(\(x\) => x.lan === language\)/);
  assert.match(source, /tracks.find\(\(x\) => x.lan === "ai-" \+ language\)/);
  assert.match(source, /reason: "subtitle_track_not_found"/);
  assert.match(source, /requestedLanguage: language, trackCount: tracks.length, availableTracks/);
});
