import * as mediabunny from "mediabunny";
import { registerMediabunnyServer } from "@mediabunny/server";
import { transcodeAudioClip } from "./audio-transcode.mjs";
import { createDashRangeReader, parseSidx } from "./dash-range.mjs";

const { ALL_FORMATS, BufferSource, CustomSource, Input, Logging, LogLevel, UrlSource, VideoSampleSink } = mediabunny;
registerMediabunnyServer();
Logging.level = LogLevel.Errors;

function makeSource({ bytes, url, track, headers }) {
  if (bytes) return new BufferSource(bytes);
  if (url) return new UrlSource(url, { requestInit: { headers }, maxCacheSize: 32 * 1024 * 1024 });
  const reader = createDashRangeReader(track, { headers });
  return new CustomSource({
    getSize: () => reader.getSize(),
    read: (start, end) => reader.read(start, end - 1),
    dispose: () => reader.dispose(),
    prefetchProfile: "network",
    maxCacheSize: 16 * 1024 * 1024,
  });
}

function packRgba(bytes, layouts, width, height) {
  const rowBytes = width * 4;
  const { stride = rowBytes, offset = 0 } = layouts?.[0] ?? {};
  if (stride === rowBytes && offset === 0 && bytes.byteLength === height * rowBytes) return bytes;
  const packed = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const start = offset + y * stride;
    packed.set(bytes.subarray(start, start + rowBytes), y * rowBytes);
  }
  return packed;
}

async function encodeSample(sample, quality, maxWidth) {
  const displayWidth = sample.displayWidth || sample.codedWidth;
  const working = maxWidth && displayWidth > maxWidth ? await sample.transform({ width: maxWidth }) : sample;
  try {
    const width = Number(working.displayWidth || working.codedWidth);
    const height = Number(working.displayHeight || working.codedHeight);
    if (!width || !height) throw new Error("Decoded frame has no display size.");
    const rgba = new Uint8Array(working.allocationSize({ format: "RGBA" }));
    const layout = await working.copyTo(rgba, { format: "RGBA" });
    const { default: sharp } = await import("sharp");
    const jpeg = await sharp(packRgba(rgba, layout, width, height), { raw: { width, height, channels: 4 } })
      .jpeg({ quality }).toBuffer();
    return { jpeg, width, height };
  } finally {
    if (working !== sample) working.close();
  }
}

async function decodeSparse(input, times, { quality, maxWidth, transport, itag }) {
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("No video track in the media.");
    const duration = transport === "https" ? await track.computeDuration() : 0;
    const timestamps = times.map(t => duration > 0 && t >= duration ? Math.max(0, duration * 0.5) : t);
    const frames = [];
    const sink = new VideoSampleSink(track);
    let index = 0;
    for await (const sample of sink.samplesAtTimestamps(timestamps)) {
      const t = times[index++];
      const started = Date.now();
      if (!sample) {
        frames.push({ t, ok: false, error: "no frame at timestamp", ms: Date.now() - started });
        continue;
      }
      try {
        const encoded = await encodeSample(sample, 85, maxWidth);
        frames.push({ t, ok: true, actualSeconds: sample.timestamp, ms: Date.now() - started, q: quality, ...encoded, path: transport, itag });
      } catch (error) {
        frames.push({ t, ok: false, error: String(error?.message || error), ms: Date.now() - started });
      } finally {
        sample.close();
      }
    }
    return frames;
  } finally {
    await input.dispose();
  }
}

async function sparseFrames({ batches, quality, maxHeight, transport }, progress) {
  const maxWidth = maxHeight >= 1080 ? 1920 : maxHeight <= 360 ? 640 : 1280;
  const frames = [];
  for (const [index, { source, times, itag }] of batches.entries()) {
    const input = new Input({ formats: ALL_FORMATS, source: makeSource(source) });
    frames.push(...await decodeSparse(input, times, { quality, maxWidth, transport, itag }));
    if (index + 1 < batches.length) progress();
  }
  return frames;
}

async function decodeDashFragment(initInput, media, segment, jobs, frames, quality) {
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(media), initInput });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("No video track in DASH fragment");
    const first = await track.getFirstTimestamp();
    const end = await track.computeDuration({ skipLiveWait: true });
    const sink = new VideoSampleSink(track, { hardwareAcceleration: "prefer-software" });
    for (const { time, index } of jobs) {
      const query = time < first ? first : time >= end ? Infinity : time;
      const sample = await sink.getSample(query);
      if (!sample) throw new Error("Could not decode frame at " + time);
      try {
        frames[index] = {
          requested: time,
          actual: sample.timestamp,
          ...await encodeSample(sample, quality),
          segment: { index: segment.i, start: segment.t0, end: segment.t1, bytes: media.length },
        };
      } finally {
        sample.close();
      }
    }
  } finally {
    await input.dispose();
  }
}

async function dashFrames({ track, headers, requested, quality, duration }) {
  const base = track.segment_base || track.SegmentBase;
  if (!base?.initialization || !base.index_range) throw new Error("DASH SegmentBase index unavailable");
  const reader = createDashRangeReader(track, { headers });
  let initInput;
  let networkBytes = 0;
  const read = async (start, end) => {
    const bytes = await reader.read(start, end);
    networkBytes += bytes.length;
    return bytes;
  };
  try {
    const init = await read(...String(base.initialization).split("-").map(Number));
    const range = String(base.index_range).split("-").map(Number);
    const entries = parseSidx(await read(...range), range[0]);
    if (!entries.length) throw new Error("DASH sidx contained no media references");
    const last = entries.at(-1);
    const bySegment = new Map();
    for (const [index, time] of requested.entries()) {
      const segment = entries.find(e => time >= e.t0 && time < e.t1)
        || (time >= last.t1 && time <= duration + 0.5 ? last : null);
      if (!segment) throw new Error("No DASH fragment covers timestamp " + time);
      if (!bySegment.has(segment)) bySegment.set(segment, []);
      bySegment.get(segment).push({ index, time });
    }
    initInput = new Input({ formats: ALL_FORMATS, source: new BufferSource(init) });
    const frames = [];
    for (const [segment, jobs] of bySegment) {
      const media = await read(segment.start, segment.end);
      await decodeDashFragment(initInput, media, segment, jobs, frames, quality);
    }
    return { networkBytes, frames };
  } finally {
    reader.dispose();
    await initInput?.dispose();
  }
}

const operations = new Map([
  ["audio", ({ source, ...opts }) => transcodeAudioClip(mediabunny, { ...opts, source: makeSource(source) })],
  ["sparse-frames", sparseFrames],
  ["dash-frames", dashFrames],
]);

function errorData(error, depth = 0) {
  const data = { name: error?.name || "Error", message: String(error?.message ?? error), code: error?.code, stack: error?.stack };
  if (depth < 3) {
    if (error?.cause) data.cause = errorData(error.cause, depth + 1);
    if (Array.isArray(error?.errors)) data.errors = error.errors.map(item => errorData(item, depth + 1));
  }
  return data;
}

function send(reply) {
  if (process.connected) process.send(reply, (error) => { if (error) process.exit(1); });
}

process.on("message", async ({ id, operation, args }) => {
  try {
    const run = operations.get(operation);
    if (!run) throw new Error(`Unknown media operation ${operation}`);
    const value = await run(args, () => send({ id, type: "progress" }));
    send({ id, ok: true, value });
  } catch (error) {
    send({ id, ok: false, error: errorData(error) });
  }
});
process.once("disconnect", () => process.exit(0));
