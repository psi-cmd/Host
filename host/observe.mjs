import { playwrightJsonStub } from "./browser.mjs";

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

function fromDataUrl(text) {
  const marker = ";base64,";
  const index = text.indexOf(marker);
  if (!text.startsWith("data:image/") || index < 0) return null;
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

export function mcpContentFromHostEdit(result, images = []) {
  const payload = { id: result.id, value: result.value ?? null };
  if (Array.isArray(result.logs) && result.logs.length > 0) payload.logs = result.logs;
  if (Array.isArray(result.observe) && result.observe.length > 0) payload.observe = result.observe;
  const content = [{ type: "text", text: JSON.stringify(payload, null, 2) }];
  for (const image of images) {
    content.push({
      type: "image",
      mimeType: image.mimeType,
      data: Buffer.from(image.bytes).toString("base64"),
    });
  }
  return { content };
}
