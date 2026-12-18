import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHostApi } from "./runtime.mjs";
import { formatOcrResult, recognizeOcr } from "./ocr.mjs";

const root = fileURLToPath(new URL("../native/system-ocr/", import.meta.url));
const installed = process.platform === "win32" && fs.existsSync(path.join(root, "system-ocr.node"));
const fixture = (name) => path.join(root, "fixtures", name);

test("missing or incompatible OCR bindings report how to rebuild the addon", async (t) => {
  const original = Module.prototype.require;
  const failure = new Error("unavailable addon");
  t.mock.method(Module.prototype, "require", function (name) {
    if (name === path.join(root, "system-ocr.node")) throw failure;
    return original.call(this, name);
  });
  for (const code of ["MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED"]) {
    failure.code = code;
    await assert.rejects(recognizeOcr(Buffer.from("image")), (error) => {
      assert.equal(error.code, "HOST_OCR_UNAVAILABLE");
      assert.equal(error.cause, failure);
      assert.match(error.message, /npm run ocr:build/);
      return true;
    });
  }
});

function checkWordBoxes(result) {
  assert.ok(result.width > 0 && result.height > 0);
  assert.ok(result.words.length > 0);
  for (const word of result.words) {
    assert.ok(word.text.length > 0);
    assert.ok(word.x >= 0 && word.y >= 0);
    assert.ok(word.w > 0 && word.h > 0);
    assert.ok(word.x + word.w <= result.width + 0.001);
    assert.ok(word.y + word.h <= result.height + 0.001);
  }
}

test("Host OCR converts normalized native geometry to image pixels", () => {
  const result = formatOcrResult({
    text: "Verify human",
    width: 1000,
    height: 500,
    lines: [{
      text: "Verify human",
      boundingBox: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
      words: [{ text: "Verify", boundingBox: { x: 0.1, y: 0.2, width: 0.2, height: 0.1 } }],
    }],
  }, "en-US");
  assert.deepEqual(result.words, [{ text: "Verify", x: 100, y: 100, w: 200, h: 50 }]);
  assert.equal(result.lines[0].w, 500);
});

test("OCR recognizes PNG and JPEG from both paths and bytes", { skip: !installed }, async () => {
  for (const name of ["line-layout.png", "line-layout.jpg"]) {
    const image = fixture(name);
    for (const input of [image, fs.readFileSync(image)]) {
      const result = await recognizeOcr(input);
      assert.equal(result.text, "TOP BOTTOM");
      assert.deepEqual(result.words.map((w) => w.text), ["TOP", "BOTTOM"]);
      assert.deepEqual([result.width, result.height], [720, 480]);
      checkWordBoxes(result);
    }
  }
});

test("Host public OCR entry accepts image bytes and paths", { skip: !installed }, async () => {
  const host = createHostApi("h-ocr-api-smoke");
  const input = fixture("sample.png");
  const buffer = fs.readFileSync(input);
  const [byPath, byBuffer, byData] = await Promise.all([
    host.ocr(input),
    host.ocr(buffer),
    host.ocr({ data: buffer.toString("base64") }),
  ]);
  for (const result of [byPath, byBuffer, byData]) {
    assert.equal(result.text, "Sample Text");
    assert.deepEqual(result.words.map((w) => w.text), ["Sample", "Text"]);
    checkWordBoxes(result);
  }
});

test("OCR surfaces unavailable language errors", { skip: !installed }, async () => {
  await assert.rejects(recognizeOcr(fixture("sample.png"), { language: "zz-QQ" }));
});
