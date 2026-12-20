import { createRequire } from "node:module";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { imageBytesFromInput } from "./observe.mjs";
import { HostError } from "./errors.mjs";

const require = createRequire(import.meta.url);
export const OCR_NATIVE_FILE = fileURLToPath(new URL("../native/system-ocr/system-ocr.node", import.meta.url));
let native;

function engine() {
  if (!native) {
    try {
      native = require(OCR_NATIVE_FILE);
    } catch (error) {
      if (error?.code === "MODULE_NOT_FOUND" || error?.code === "ERR_DLOPEN_FAILED") {
        throw new HostError("HOST_OCR_UNAVAILABLE", "Host OCR could not load its native module. The pixel-coordinate API requires Windows. Run npm run ocr:build there (see docs/agent-setup/native.md#ocr).", { cause: error });
      }
      throw error;
    }
  }
  return native;
}

function pixelBox(box, width, height) {
  return {
    x: box.x * width,
    y: box.y * height,
    w: box.width * width,
    h: box.height * height,
  };
}

/** Native OCR output is normalized; Host returns pixel coordinates for GUI composition. */
export function formatOcrResult(raw, language) {
  const { width, height } = raw;
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error("OCR backend did not return valid image dimensions.");
  }
  const words = [];
  const lines = raw.lines.map((line) => {
    const lineWords = (line.words || []).map((word) => ({
      text: word.text,
      ...pixelBox(word.boundingBox, width, height),
    }));
    words.push(...lineWords);
    return { text: line.text, ...pixelBox(line.boundingBox, width, height), words: lineWords };
  });
  return { text: raw.text, width, height, language, lines, words };
}

/** Input: PNG/JPEG/WebP/etc bytes, data URL, {data} base64, or a Host-resolved image path. */
export async function recognizeOcr(input, { language = "en-US" } = {}, { readPath = fs.readFile } = {}) {
  if (typeof language !== "string" || !language.trim()) {
    throw new TypeError("host.ocr language must be a non-empty language tag.");
  }
  const bytes = imageBytesFromInput(input);
  const image = bytes === null ? await readPath(input) : bytes;
  const result = await engine().recognize(image, undefined, [language]);
  return formatOcrResult(result, language);
}
