import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  HeadlessSparsePlayerAdapter,
  collectSabrAudioSegments,
  forgetSabrPlayback,
  gopCoversTimeMs,
  pickSabrAudioFormat,
  pickSabrVideoFormat,
  sabrDiagnostics,
  wrapWebPlayer,
} from "./sabr.mjs";

test("pickSabrVideoFormat prefers mp4 AV1 by default and AVC when requested", () => {
  const formats = [
    { itag: 247, mimeType: "video/webm; codecs=\"vp9\"", qualityLabel: "720p", height: 720, bitrate: 800000 },
    { itag: 398, mimeType: "video/mp4; codecs=\"av01.0.05M.08\"", qualityLabel: "720p", height: 720, bitrate: 700000 },
    { itag: 136, mimeType: "video/mp4; codecs=\"avc1.4d401f\"", qualityLabel: "720p", height: 720, bitrate: 1000000 },
  ];
  assert.equal(pickSabrVideoFormat(formats, "720p").itag, 398);
  assert.equal(pickSabrVideoFormat(formats, "720p", { preferAvc: true }).itag, 136);
  assert.equal(pickSabrVideoFormat(formats, "720p", { itag: 247 }).itag, 247);
});

test("pickSabrAudioFormat prefers an original non-DRC audio track", () => {
  const formats = [
    { itag: 140, mimeType: "audio/mp4", bitrate: 130000, isOriginal: true, isDrc: true },
    { itag: 251, mimeType: "audio/webm", bitrate: 128000, isOriginal: true, isDrc: false },
    { itag: 250, mimeType: "audio/webm", bitrate: 64000, isOriginal: true, isDrc: false },
  ];
  assert.equal(pickSabrAudioFormat(formats).itag, 251);
});

test("SABR audio seeks just past the segment end when a boundary returns the preceding segment", async () => {
  const requests = [];
  const data = Uint8Array.of(1);
  const result = await collectSabrAudioSegments(30_000, 40_000, async (timeMs) => {
    requests.push(timeMs);
    const startMs = requests.length === 1 ? 20_001 : 30_001;
    return { segment: { startMs, durationMs: 10_000 }, data };
  });
  assert.deepEqual(requests, [30_000, 30_002]);
  assert.deepEqual(result.segments.map(segment => segment.startMs), [20_001, 30_001]);
  assert.deepEqual(result.mediaParts, [data, data]);
});

test("SABR audio stops when a repeated segment cannot extend the requested window", async () => {
  let requests = 0;
  await assert.rejects(collectSabrAudioSegments(30_000, 40_000, async () => {
    requests += 1;
    return { segment: { startMs: 20_001, durationMs: 10_000 }, data: Uint8Array.of(1) };
  }), /stopped advancing/);
  assert.equal(requests, 2);
});

test("gopCoversTimeMs accepts only short content segments covering the target", () => {
  assert.equal(gopCoversTimeMs({ startMs: 76240, durationMs: 6680, isInitSeg: false }, 80000), true);
  assert.equal(gopCoversTimeMs({ startMs: 76240, durationMs: 6680, isInitSeg: false }, 90000), false);
  assert.equal(gopCoversTimeMs({ startMs: 0, durationMs: 0, isInitSeg: true }, 0), false);
  assert.equal(gopCoversTimeMs({ startMs: 0, durationMs: 20000, isInitSeg: false }, 1000), false);
});

test("HeadlessSparsePlayerAdapter exposes only player state and interceptor hooks", async () => {
  const player = new HeadlessSparsePlayerAdapter();
  const manager = { marker: true };
  const cache = { marker: true };
  player.initialize(null, manager, cache);
  const video = { itag: 398, width: 1280, height: 720 };
  const audio = { itag: 251 };
  player.setSelection(160, video, audio);
  assert.equal(player.getPlayerTime(), 160);
  assert.equal(player.getPlaybackRate(), 1);
  assert.equal(player.getBandwidthEstimate(), 25_000_000);
  assert.deepEqual(player.getActiveTrackFormats(video), { videoFormat: video, audioFormat: audio });
  assert.deepEqual(player.getActiveTrackFormats(audio), { audioFormat: audio, videoFormat: video });
  const request = async (value) => value;
  const response = async (value) => value;
  player.registerRequestInterceptor(request);
  player.registerResponseInterceptor(response);
  assert.equal(player.requestInterceptor, request);
  assert.equal(player.responseInterceptor, response);
  assert.equal(player.requestMetadataManager, manager);
  assert.equal(player.cacheManager, cache);
});

test("wrapWebPlayer marks already signed WEB URLs so they are not deciphered again", () => {
  const wrapped = wrapWebPlayer({
    playabilityStatus: { status: "OK" },
    streamingData: {
      serverAbrStreamingUrl: "https://example.test/sabr?n=signed",
      adaptiveFormats: [{ itag: 398, mimeType: "video/mp4", height: 720 }],
    },
    playerConfig: {
      mediaCommonConfig: {
        mediaUstreamerRequestConfig: { videoPlaybackUstreamerConfig: "cfg" },
      },
    },
    videoDetails: { title: "Example", lengthSeconds: "213" },
  }, { signedUrl: true });
  assert.equal(wrapped.__signedWebUrl, true);
  assert.equal(wrapped.playability_status.status, "OK");
  assert.equal(wrapped.basic_info.duration, 213);
  assert.equal(wrapped.streaming_data.adaptive_formats[0].itag, 398);
});

test("SABR transport delegates the control plane to googlevideo upstream", () => {
  const path = fileURLToPath(new URL("./sabr.mjs", import.meta.url));
  const src = fs.readFileSync(path, "utf8");
  assert.equal(src.includes("SabrStreamingAdapter"), true);
  assert.equal(src.includes("SabrUmpProcessor"), true);
  assert.equal(src.includes("HeadlessSparsePlayerAdapter"), true);
  assert.equal(src.includes("VideoPlaybackAbrRequest"), false);
  assert.equal(src.includes("makeSabrAbrRequestFields"), false);
  assert.equal(src.includes("buildSabrBufferedRanges"), false);
  assert.equal(src.includes("stickyVideoTemplate"), false);
  assert.equal(src.includes("SabrContextUpdate"), false);
  assert.equal(fs.existsSync(fileURLToPath(new URL("./youtube-sabr-ump.mjs", import.meta.url))), false);
});

test("diagnostics are bounded internal state and forgetSabrPlayback is safe on empty state", () => {
  forgetSabrPlayback();
  const before = sabrDiagnostics({ clear: true });
  assert.ok(Array.isArray(before));
  assert.deepEqual(sabrDiagnostics(), []);
});
