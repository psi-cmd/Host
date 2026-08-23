import assert from "node:assert/strict";
import test from "node:test";
import {
  parseVideoId,
  normalizeTimes,
  sapisidhash,
  cookieValue,
  pickHttpsVideoFormat,
  youtubeCookieFromOptions,
  youtubeCredentialKey,
} from "./runtime.mjs";

test("parseVideoId accepts watch, short, and bare ids", () => {
  assert.equal(parseVideoId("dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(parseVideoId("https://youtu.be/dQw4w9WgXcQ?si=abc"), "dQw4w9WgXcQ");
  assert.equal(parseVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s"), "dQw4w9WgXcQ");
  assert.equal(parseVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.throws(() => parseVideoId("nope"), /11-character/);
});

test("normalizeTimes sorts, uniques, and caps", () => {
  assert.deepEqual(normalizeTimes([3, 1, 1, 2]), [1, 2, 3]);
  assert.throws(() => normalizeTimes([]), /timestamp/);
  assert.throws(() => normalizeTimes([0, 1, 2, 3, 4, 5, 6, 7, 8]), /At most 8/);
});

test("sapisidhash and cookieValue", () => {
  const hash = sapisidhash("secret", "https://www.youtube.com");
  assert.match(hash, /^SAPISIDHASH \d+_[a-f0-9]{40}$/);
  assert.equal(cookieValue("SID=a; SAPISID=secret; PREF=f1", "SAPISID"), "secret");
});

test("pickHttpsVideoFormat prefers capped-height video then itag 18", () => {
  const streaming = {
    formats: [{ itag: 18, url: "https://googlevideo.com/18", mimeType: "video/mp4", height: 360 }],
    adaptiveFormats: [
      { itag: 137, url: "https://googlevideo.com/137", mimeType: "video/mp4", height: 1080, width: 1920 },
      { itag: 136, url: "https://googlevideo.com/136", mimeType: "video/mp4", height: 720, width: 1280 },
      { itag: 140, url: "https://googlevideo.com/140", mimeType: "audio/mp4" },
      { itag: 999, url: "https://googlevideo.com/v?sabr=1", mimeType: "video/mp4", height: 720 },
    ],
  };
  const picked = pickHttpsVideoFormat(streaming, { maxHeight: 720 });
  assert.equal(picked.itag, 136);
  assert.equal(pickHttpsVideoFormat({ formats: [], adaptiveFormats: [] }), null);
});

test("pickHttpsVideoFormat refuses 360p https when hd720 minHeight is required", () => {
  const streaming = {
    formats: [{ itag: 18, url: "https://googlevideo.com/18", mimeType: "video/mp4", height: 360 }],
    adaptiveFormats: [],
  };
  assert.equal(pickHttpsVideoFormat(streaming, { maxHeight: 720, minHeight: 720 }), null);
});


test("YouTube credential snapshots have distinct cache identities", () => {
  assert.equal(youtubeCookieFromOptions({ secrets: { YOUTUBE_COOKIE: "cookie-a" } }), "cookie-a");
  assert.notEqual(youtubeCredentialKey({ youtubeCookie: "cookie-a" }), youtubeCredentialKey({ youtubeCookie: "cookie-b" }));
  assert.equal(youtubeCredentialKey({ youtubeCookie: "" }), "anonymous");
});
