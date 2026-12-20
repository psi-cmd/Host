import { playwrightJsonStub } from "./automation/browser.mjs";
import { HostError } from "./errors.mjs";

export function sniffImageMime(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export function imageStub(mimeType, byteLength) {
  return { observe: "image", mimeType, bytes: byteLength };
}

export function sniffAudioMime(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WAVE"
  ) {
    return "audio/wav";
  }
  if (buf.length >= 4 && buf.toString("ascii", 0, 4) === "fLaC") return "audio/flac";
  if (buf.length >= 4 && buf.toString("ascii", 0, 4) === "OggS") return "audio/ogg";
  if (buf.length >= 3 && buf.toString("ascii", 0, 3) === "ID3") return "audio/mpeg";
  if (
    buf.length >= 2 &&
    buf[0] === 0xff &&
    (buf[1] & 0xe0) === 0xe0 &&
    (buf[1] & 0x18) !== 0x08 &&
    (buf[1] & 0x06) !== 0x00
  ) {
    return "audio/mpeg";
  }
  return null;
}

export function audioStub(mimeType, byteLength) {
  return { observe: "audio", mimeType, bytes: byteLength };
}

function fromDataUrl(text) {
  const marker = ";base64,";
  const index = text.indexOf(marker);
  if (!text.startsWith("data:image/") || index < 0) return null;
  return Buffer.from(text.slice(index + marker.length), "base64");
}

function audioFromDataUrl(text) {
  const marker = ";base64,";
  const index = text.indexOf(marker);
  if (!text.startsWith("data:audio/") || index < 0) return null;
  return Buffer.from(text.slice(index + marker.length), "base64");
}

/**
 * Turn runtime image input into a Buffer, or null when `input` is a filesystem path.
 */
export function imageBytesFromInput(input) {
  if (input == null) throw new Error("host.observe.image requires bytes, a path, or { data }.");
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === "string") {
    const fromUrl = fromDataUrl(input);
    if (fromUrl) return fromUrl;
    return null;
  }
  if (typeof input === "object" && typeof input.data === "string") {
    const fromUrl = fromDataUrl(input.data);
    if (fromUrl) return fromUrl;
    return Buffer.from(input.data, "base64");
  }
  throw new Error("host.observe.image accepts a path, Uint8Array/Buffer, data URL, or { data } base64.");
}

export function decodeObservedImage(input) {
  const bytes = imageBytesFromInput(input);
  if (bytes === null) return { path: String(input) };
  if (bytes.length === 0) throw new Error("host.observe.image bytes must be non-empty.");
  const mimeType = sniffImageMime(bytes);
  if (!mimeType) throw new Error("host.observe.image supports PNG, JPEG, and WebP only.");
  return { bytes, mimeType, stub: imageStub(mimeType, bytes.length) };
}

export async function cropObservedImage(decoded, crop, unit = "normalized") {
  if (!Array.isArray(crop) || crop.length !== 4 || !Array.from(crop).every(Number.isFinite)) {
    throw new TypeError("image crop must be [x1, y1, x2, y2] with finite coordinates.");
  }
  if (unit !== "normalized" && unit !== "px") {
    throw new TypeError('image crop unit must be "normalized" or "px".');
  }
  const [x1, y1, x2, y2] = crop;
  if (x1 < 0 || y1 < 0 || x2 <= x1 || y2 <= y1 ||
      (unit === "normalized" && (x2 > 1 || y2 > 1)) ||
      (unit === "px" && !crop.every(Number.isInteger))) {
    throw new RangeError("image crop must be a non-empty rectangle within the image; pixel coordinates must be integers.");
  }
  const { default: sharp } = await import("sharp").catch((cause) => {
    throw new HostError("HOST_SHARP_UNAVAILABLE",
      `Image cropping requires sharp with its native binding. Run npm install in the Host repository (see docs/setup/native.md). ${cause.message}`,
      { cause });
  });
  const image = sharp(decoded.bytes);
  const metadata = await image.metadata();
  const { width: sourceWidth, height: sourceHeight } = metadata.autoOrient;
  const [left, top, right, bottom] = unit === "px" ? crop : [
    Math.floor(x1 * sourceWidth), Math.floor(y1 * sourceHeight),
    Math.ceil(x2 * sourceWidth), Math.ceil(y2 * sourceHeight),
  ];
  if (right > sourceWidth || bottom > sourceHeight) {
    throw new RangeError("image crop exceeds the source image bounds.");
  }
  const width = right - left;
  const height = bottom - top;
  const bytes = await image.autoOrient().extract({ left, top, width, height }).png().toBuffer();
  const geometry = { width, height, sourceWidth, sourceHeight, crop: [left, top, right, bottom] };
  return { bytes, mimeType: "image/png", geometry, stub: { ...imageStub("image/png", bytes.length), ...geometry } };
}

/**
 * Turn runtime audio input into a Buffer, or null when `input` is a filesystem path.
 */
export function audioBytesFromInput(input) {
  if (input == null) throw new Error("host.observe.audio requires bytes, a path, or { data }.");
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === "string") {
    const fromUrl = audioFromDataUrl(input);
    if (fromUrl) return fromUrl;
    return null;
  }
  if (typeof input === "object" && typeof input.data === "string") {
    const fromUrl = audioFromDataUrl(input.data);
    if (fromUrl) return fromUrl;
    return Buffer.from(input.data, "base64");
  }
  throw new Error("host.observe.audio accepts a path, Uint8Array/Buffer, data URL, or { data } base64.");
}

export function decodeObservedAudio(input) {
  const bytes = audioBytesFromInput(input);
  if (bytes === null) return { path: String(input) };
  if (bytes.length === 0) throw new Error("host.observe.audio bytes must be non-empty.");
  const mimeType = sniffAudioMime(bytes);
  if (!mimeType) throw new Error("host.observe.audio supports WAV, MP3, FLAC, and Ogg only.");
  return { bytes, mimeType, stub: audioStub(mimeType, bytes.length) };
}

function replaceBinary(value, seen) {
  if (value == null || typeof value !== "object") return value;
  if (Buffer.isBuffer(value)) return { type: "bytes", bytes: value.length };
  if (value instanceof ArrayBuffer) return { type: "bytes", bytes: value.byteLength };
  if (ArrayBuffer.isView(value)) return { type: "bytes", bytes: value.byteLength };
  const playwright = playwrightJsonStub(value);
  if (playwright) return playwright;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => replaceBinary(item, seen));
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = replaceBinary(item, seen);
  return out;
}

export function freezeJsonValue(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(replaceBinary(value, new WeakSet())));
  } catch {
    return { text: String(value) };
  }
}

export function mcpContentFromHostEdit(result, observations = []) {
  const payload = { id: result.id, value: result.value ?? null };
  if (result.execution) payload.execution = result.execution;
  if (result.background) payload.background = result.background;
  if (Array.isArray(result.unboundResults) && result.unboundResults.length > 0) payload.unboundResults = result.unboundResults;
  if (Array.isArray(result.mail) && result.mail.length > 0) payload.mail = result.mail;
  if (Array.isArray(result.logs) && result.logs.length > 0) payload.logs = result.logs;
  if (Array.isArray(result.observe) && result.observe.length > 0) payload.observe = result.observe;
  const content = [{ type: "text", text: JSON.stringify(payload, null, 2) }];
  for (const observation of observations) {
    content.push({
      type: observation.observe,
      mimeType: observation.mimeType,
      data: Buffer.from(observation.bytes).toString("base64"),
    });
  }
  return { content };
}
