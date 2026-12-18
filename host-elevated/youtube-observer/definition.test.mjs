import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importElevatedFactory } from "#host/elevated/loader.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => fs.readFileSync(path.join(here, name), "utf8");

test("youtube observer tracked definition exposes transcript, sparse frames, and audio clips", () => {
  const meta = JSON.parse(read("meta.json"));
  const doc = read("doc.md");
  const dev = read("DEVELOPMENT.md");
  const source = read("create.mjs");
  assert.equal(meta.name, "youtube-observer");
  assert.match(meta.usageLine, /frames\(url/);
  assert.match(meta.usageLine, /transcript\(url\)/);
  assert.match(meta.usageLine, /audio\(url/);
  assert.match(meta.usageLine, /not Chrome/);
  assert.match(doc, /transcript\(urlOrVideoId/);
  assert.match(doc, /frames\(urlOrVideoId/);
  assert.match(doc, /audio\(urlOrVideoId/);
  assert.match(doc, /does not open a browser tab or use Chrome DevTools/);
  assert.match(doc, /hd720/);
  assert.match(dev, /SabrStreamingAdapter/);
  assert.match(dev, /SabrUmpProcessor/);
  assert.match(dev, /playerTimeMs/);
  assert.match(dev, /server backoff/);
  assert.match(dev, /no custom buffered-range hole rewrite/i);
  assert.equal(/Sabr|Innertube|playerTimeMs/.test(doc), false);
  assert.match(doc, /YOUTUBE_COOKIE/);
  assert.equal(doc.includes("host.close()"), true);
  assert.equal(doc.includes("wait for the Node SABR client"), false);
  assert.equal(source.includes("sourceDir"), false);
  assert.match(source, /\{ host, secrets, cacheDir \}/);
  assert.match(source, /\.\/runtime\.mjs/);
});

test("youtube observer runtime stays Node/SABR-only and keeps one transcript body", () => {
  const native = fs.readFileSync(new URL("./runtime.mjs", import.meta.url), "utf8");
  assert.equal(native.includes("youtube-frame-grab"), false);
  assert.equal(native.includes("youtube-transcript.mjs"), false);
  assert.equal(native.includes("host.cdp"), false);
  assert.equal(native.includes("sabr.mjs"), true);
  assert.equal(native.includes("wait for the Node SABR client"), false);
  assert.equal(native.includes("host.observe.image"), false);
  assert.equal(native.includes("host.observe.audio"), false);
  assert.match(native, /transcodeAudioClip\(mediabunny, \{/);
  assert.match(native, /clip: new Uint8Array\(audioBuffer\)/);
  assert.equal(/transcript: segmentsToTimestampedText\(segments\),\s*segments,/.test(native), false);
});

test("youtube observer tracked factory imports as Host ESM", async () => {
  const factory = await importElevatedFactory(path.join(here, "create.mjs"));
  assert.equal(typeof factory, "function");
  const cap = await factory({ host: {}, secrets: {}, cacheDir: path.join(here, ".test-cache") });
  assert.equal(typeof cap.transcript, "function");
  assert.equal(typeof cap.frames, "function");
  assert.equal(typeof cap.audio, "function");
  assert.equal(typeof cap.closeTab, "function");
});
