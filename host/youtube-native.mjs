import { createHash } from "node:crypto";
import {
  choosePrimaryCaptionTrack,
  json3ToSegments,
  segmentsToTimestampedText,
} from "./youtube-captions.mjs";

const PLAYER = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const MAX_FRAMES = 8;
const playerByVideo = new Map();

export const ANDROID_CLIENT = {
  ua: "com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip",
  client: {
    clientName: "ANDROID",
    clientVersion: "21.26.364",
    androidSdkVersion: 30,
    osName: "Android",
    osVersion: "11",
  },
};

export const IOS_CLIENT = {
  ua: "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
  client: {
    clientName: "IOS",
    clientVersion: "21.26.4",
    deviceMake: "Apple",
    deviceModel: "iPhone16,2",
    osName: "iPhone",
    osVersion: "18.3.2.22D82",
  },
};

export const WEB_CLIENT = {
  ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  client: { clientName: "WEB", clientVersion: "2.20260708.00.00", hl: "en", gl: "US" },
};

export function parseVideoId(value) {
  const raw = String(value || "").trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  const patterns = [
    /youtu\.be\/([A-Za-z0-9_-]{11})/i,
    /[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/i,
    /youtube\.com\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(raw);
    if (match) return match[1];
  }
  throw new Error("Could not resolve an 11-character YouTube video id.");
}

export function normalizeTimes(times) {
  const values = (Array.isArray(times) ? times : [times]).map(Number).filter((t) => Number.isFinite(t) && t >= 0);
  const out = [...new Set(values)].sort((a, b) => a - b);
  if (!out.length) throw new Error("At least one non-negative timestamp is required.");
  if (out.length > MAX_FRAMES) throw new Error("At most " + MAX_FRAMES + " timestamps are supported per call.");
  return out;
}

export function sapisidhash(sapisid, origin = "https://www.youtube.com") {
  const ts = Math.floor(Date.now() / 1000);
  const hash = createHash("sha1").update(`${ts} ${sapisid} ${origin}`).digest("hex");
  return `SAPISIDHASH ${ts}_${hash}`;
}

export function youtubeCookieFromEnv() {
  return String(process.env.YOUTUBE_COOKIE || process.env.YOUTUBE_COOKIES || "").trim();
}

export function cookieValue(header, name) {
  const match = new RegExp("(?:^|;\\s*)" + name + "=([^;]+)").exec(String(header || ""));
  return match ? match[1] : "";
}

export function webAuthHeaders(cookieHeader) {
  const headers = {
    cookie: cookieHeader,
    origin: "https://www.youtube.com",
    referer: "https://www.youtube.com/",
  };
  const sapisid = cookieValue(cookieHeader, "SAPISID") || cookieValue(cookieHeader, "__Secure-1PSID");
  if (sapisid) headers.authorization = sapisidhash(sapisid);
  return headers;
}

function allFormats(streaming) {
  return [...(streaming?.formats || []), ...(streaming?.adaptiveFormats || [])];
}

export function pickHttpsVideoFormat(streaming, { maxHeight = 720, minHeight = 0 } = {}) {
  const floor = Math.max(144, Number(minHeight) || 0);
  const https = allFormats(streaming).filter((f) => f.url && !String(f.url).includes("sabr=1"));
  const progressive = https.find((f) => f.itag === 18);
  const adaptive = https
    .filter((f) => f.width || f.height)
    .filter((f) => !String(f.mimeType || "").includes("audio"))
    .sort((a, b) => Number(b.height || 0) - Number(a.height || 0))
    .find((f) => {
      const height = Number(f.height || 0);
      return height <= maxHeight && height >= floor;
    });
  if (adaptive) return adaptive;
  if (progressive && Number(progressive.height || 0) >= floor) return progressive;
  return https.find((f) => Number(f.height || 0) >= floor) || null;
}

export async function innertubePlayer(videoId, spec, extraHeaders = {}) {
  const res = await fetch(PLAYER, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": spec.ua,
      "x-youtube-client-name": spec.client.clientName,
      "x-youtube-client-version": spec.client.clientVersion,
      ...extraHeaders,
    },
    body: JSON.stringify({
      context: { client: spec.client },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json();
  return { http: res.status, json, client: spec.client.clientName };
}

export async function resolvePlayer(videoId) {
  const cached = playerByVideo.get(videoId);
  if (cached) return cached;
  const attempts = [];
  const android = await innertubePlayer(videoId, ANDROID_CLIENT);
  attempts.push({ client: "ANDROID", playability: android.json?.playabilityStatus?.status || "" });
  if (android.json?.playabilityStatus?.status === "OK") {
    const result = { ...android, attempts };
    playerByVideo.set(videoId, result);
    return result;
  }

  const ios = await innertubePlayer(videoId, IOS_CLIENT);
  attempts.push({ client: "IOS", playability: ios.json?.playabilityStatus?.status || "" });
  if (ios.json?.playabilityStatus?.status === "OK") {
    const result = { ...ios, attempts };
    playerByVideo.set(videoId, result);
    return result;
  }

  const cookie = youtubeCookieFromEnv();
  if (cookie) {
    const web = await innertubePlayer(videoId, WEB_CLIENT, webAuthHeaders(cookie));
    attempts.push({ client: "WEB", playability: web.json?.playabilityStatus?.status || "" });
    if (web.json?.playabilityStatus?.status === "OK") {
      const result = { ...web, attempts, cookie: true };
      playerByVideo.set(videoId, result);
      return result;
    }
  }

  const reason = android.json?.playabilityStatus?.reason || ios.json?.playabilityStatus?.reason || "player failed";
  const hint = /not a bot|LOGIN_REQUIRED/i.test(String(reason) + attempts.map((a) => a.playability).join(" "))
    ? " Set YOUTUBE_COOKIE to a logged-in YouTube Cookie header (SAPISID included). This capability does not use Chrome CDP."
    : "";
  throw new Error(`YouTube player ${attempts.map((a) => a.client + "=" + a.playability).join(" ")}: ${reason}.${hint}`);
}

async function fetchJson3(baseUrl, ua, extraHeaders = {}) {
  const url = new URL(baseUrl);
  url.searchParams.set("fmt", "json3");
  const res = await fetch(url, {
    headers: { "user-agent": ua, ...extraHeaders },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!text) throw new Error("timedtext response was empty");
  return JSON.parse(text);
}

export async function nativeTranscript(value) {
  const videoId = parseVideoId(value);
  const resolved = await resolvePlayer(videoId);
  const json = resolved.json;
  const tracklist = json?.captions?.playerCaptionsTracklistRenderer;
  const chosen = choosePrimaryCaptionTrack(tracklist);
  if (!chosen?.track?.baseUrl) throw new Error("No primary YouTube caption track is available.");
  const track = chosen.track;
  const spec = resolved.client === "WEB" ? WEB_CLIENT : resolved.client === "IOS" ? IOS_CLIENT : ANDROID_CLIENT;
  const extra = resolved.cookie ? webAuthHeaders(youtubeCookieFromEnv()) : {};
  const payload = await fetchJson3(track.baseUrl, spec.ua, extra);
  const segments = json3ToSegments(payload);
  if (!segments.length) throw new Error("Caption track decoded to zero cues.");
  return {
    videoId,
    title: String(json?.videoDetails?.title || ""),
    durationSeconds: Number(json?.videoDetails?.lengthSeconds || 0),
    sourceLanguage: String(track.languageCode || ""),
    track: {
      languageCode: track.languageCode,
      kind: track.kind || "",
      name: track.name?.simpleText || "",
    },
    potSigned: /[?&]pot=/.test(String(track.baseUrl || "")),
    cueCount: segments.length,
    transcript: segmentsToTimestampedText(segments),
    segments,
    client: resolved.client,
  };
}

function packRgba(bytes, layouts, width, height) {
  const layout = Array.isArray(layouts) && layouts[0] ? layouts[0] : null;
  const stride = Number(layout?.stride || width * 4);
  const offset = Number(layout?.offset || 0);
  const rowBytes = width * 4;
  if (stride === rowBytes && offset === 0 && bytes.byteLength === height * rowBytes) return bytes;
  const packed = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const start = offset + y * stride;
    packed.set(bytes.subarray(start, start + rowBytes), y * rowBytes);
  }
  return packed;
}

async function sampleToJpegDataUrl(sample, { maxWidth, jpegQuality = 0.85 } = {}) {
  const displayW = Number(sample.displayWidth || sample.codedWidth || 0);
  let working = sample;
  let cloned = false;
  if (maxWidth && displayW > maxWidth) {
    working = await sample.transform({ width: maxWidth });
    cloned = true;
  }
  try {
    const width = Number(working.displayWidth || working.codedWidth);
    const height = Number(working.displayHeight || working.codedHeight);
    if (!width || !height) throw new Error("Decoded frame has no display size.");
    const rgba = new Uint8Array(working.allocationSize({ format: "RGBA" }));
    const layouts = await working.copyTo(rgba, { format: "RGBA" });
    const packed = packRgba(rgba, layouts, width, height);
    const { default: sharp } = await import("sharp");
    const buf = await sharp(packed, { raw: { width, height, channels: 4 } })
      .jpeg({ quality: Math.round(jpegQuality * 100) })
      .toBuffer();
    return {
      jpeg: "data:image/jpeg;base64," + buf.toString("base64"),
      width,
      height,
    };
  } finally {
    if (cloned && working && typeof working.close === "function") working.close();
  }
}

let mediabunnyReady = false;
async function ensureMediabunny() {
  if (mediabunnyReady) return;
  const { registerMediabunnyServer } = await import("@mediabunny/server");
  registerMediabunnyServer();
  mediabunnyReady = true;
}

async function decodeFramesFromInput(input, wanted, { quality, maxHeight, transport, itag, VideoSampleSink }) {
  const frames = [];
  const maxWidth = maxHeight >= 1080 ? 1920 : maxHeight <= 360 ? 640 : 1280;
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new Error("No video track in the media.");
    const duration = Number(await videoTrack.computeDuration()) || 0;
    const timestamps = wanted.map((t) => (duration > 0 && t >= duration ? Math.max(0, duration * 0.5) : t));
    const sink = new VideoSampleSink(videoTrack);
    let index = 0;
    for await (const sample of sink.samplesAtTimestamps(timestamps)) {
      const t = wanted[index++];
      const started = Date.now();
      if (!sample) {
        frames.push({ t, ok: false, error: "no frame at timestamp", ms: Date.now() - started });
        continue;
      }
      try {
        const encoded = await sampleToJpegDataUrl(sample, { maxWidth });
        frames.push({
          t,
          ok: true,
          actualSeconds: sample.timestamp,
          ms: Date.now() - started,
          q: quality,
          width: encoded.width,
          height: encoded.height,
          jpeg: encoded.jpeg,
          path: transport,
          itag,
        });
      } catch (error) {
        frames.push({ t, ok: false, error: String(error && error.message ? error.message : error), ms: Date.now() - started });
      } finally {
        if (typeof sample.close === "function") sample.close();
      }
    }
  } finally {
    if (input && typeof input.dispose === "function") input.dispose();
  }
  return frames;
}

export async function nativeFrames(value, times, opts = {}) {
  const videoId = parseVideoId(value);
  const wanted = normalizeTimes(times);
  const quality = String(opts.quality || "hd720");
  const maxHeight = quality === "hd1080" ? 1080 : quality === "small" ? 360 : 720;
  const minHeight = maxHeight >= 720 ? maxHeight : 0;
  const wallStarted = Date.now();
  const forceSabr = !!opts.forceSabr;
  const resolved = forceSabr ? null : await resolvePlayer(videoId);
  const format = resolved ? pickHttpsVideoFormat(resolved.json?.streamingData, { maxHeight, minHeight }) : null;

  await ensureMediabunny();
  const { ALL_FORMATS, BufferSource, Input, UrlSource, VideoSampleSink } = await import("mediabunny");

  let frames;
  let transport = "https";
  let itag = format?.itag;
  let sabrMeta = null;

  if (format?.url && !forceSabr) {
    const spec = resolved.client === "WEB" ? WEB_CLIENT : resolved.client === "IOS" ? IOS_CLIENT : ANDROID_CLIENT;
    const input = new Input({
      source: new UrlSource(format.url, {
        requestInit: { headers: { "user-agent": spec.ua } },
        maxCacheSize: 32 * 1024 * 1024,
      }),
      formats: ALL_FORMATS,
    });
    frames = await decodeFramesFromInput(input, wanted, {
      quality,
      maxHeight,
      transport: "https",
      itag: format.itag,
      VideoSampleSink,
    });
  } else {
    const { fetchSabrVideoGops } = await import("./youtube-sabr.mjs");
    const videoQuality = maxHeight >= 1080 ? "1080p" : maxHeight <= 360 ? "360p" : "720p";
    const gops = await fetchSabrVideoGops(videoId, wanted, { videoQuality });
    sabrMeta = gops[0] || null;
    frames = [];
    for (const gop of gops) {
      const input = new Input({
        source: new BufferSource(gop.bytes),
        formats: ALL_FORMATS,
      });
      frames.push(
        ...(await decodeFramesFromInput(input, gop.times, {
          quality,
          maxHeight,
          transport: "sabr",
          itag: gop.itag,
          VideoSampleSink,
        })),
      );
    }
    transport = "sabr";
    itag = sabrMeta?.itag;
  }

  return {
    videoId,
    title: String(sabrMeta?.title || resolved?.json?.videoDetails?.title || ""),
    durationSeconds: Number(sabrMeta?.durationSeconds || resolved?.json?.videoDetails?.lengthSeconds || 0),
    requestedTimes: wanted,
    adHits: 0,
    adFinished: 0,
    totalMs: Date.now() - wallStarted,
    wallMs: Date.now() - wallStarted,
    client: transport === "sabr" ? "WEB-SABR" : resolved?.client,
    path: transport,
    itag,
    frames,
  };
}

export function createYoutubeCapability(_opts = {}) {
  let lastSnapshot = { url: "", videoId: "", title: "", durationSeconds: 0 };
  return {
    transcript: async (value, _opts = {}) => {
      const result = await nativeTranscript(value);
      lastSnapshot = {
        url: "https://www.youtube.com/watch?v=" + result.videoId,
        videoId: result.videoId,
        title: result.title,
        durationSeconds: result.durationSeconds,
      };
      return result;
    },
    frames: async (value, times, opts = {}) => {
      const result = await nativeFrames(value, times, opts);
      lastSnapshot = {
        url: "https://www.youtube.com/watch?v=" + result.videoId,
        videoId: result.videoId,
        title: result.title,
        durationSeconds: result.durationSeconds,
      };
      return result;
    },
    snapshot: async () => ({ ...lastSnapshot, visibility: "hidden", ad: false }),
    closeTab: async () => ({ closed: true, note: "no browser tab" }),
    diagnostics: () => [],
  };
}
