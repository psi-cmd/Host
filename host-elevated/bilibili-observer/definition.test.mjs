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
  assert.match(source, /\{ host, secrets, cacheDir \}/);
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
