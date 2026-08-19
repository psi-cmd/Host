import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeObservedImage,
  freezeJsonValue,
  mcpContentFromHostEdit,
  sniffImageMime,
} from "../host-observe.mjs";

export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("sniffImageMime reads PNG JPEG WebP magic", () => {
  assert.equal(sniffImageMime(PNG_1X1), "image/png");
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  const webp = Buffer.alloc(12);
  webp.write("RIFF", 0);
  webp.write("WEBP", 8);
  assert.equal(sniffImageMime(webp), "image/webp");
  assert.equal(sniffImageMime(Buffer.from("not-an-image")), null);
});

test("decodeObservedImage accepts bytes, data URL, and CDP { data }", () => {
  const fromBuf = decodeObservedImage(PNG_1X1);
  assert.equal(fromBuf.mimeType, "image/png");
  assert.equal(fromBuf.stub.bytes, PNG_1X1.length);
  assert.equal(fromBuf.stub.observe, "image");

  const fromView = decodeObservedImage(new Uint8Array(PNG_1X1));
  assert.equal(fromView.mimeType, "image/png");

  const dataUrl = `data:image/png;base64,${PNG_1X1.toString("base64")}`;
  assert.equal(decodeObservedImage(dataUrl).mimeType, "image/png");
  assert.equal(decodeObservedImage({ data: PNG_1X1.toString("base64") }).mimeType, "image/png");
  assert.equal(decodeObservedImage("C:/tmp/shot.png").path, "C:/tmp/shot.png");
});

test("decodeObservedImage rejects empty and non-image bytes", () => {
  assert.throws(() => decodeObservedImage(Buffer.alloc(0)), /non-empty/);
  assert.throws(() => decodeObservedImage(Buffer.from("hello")), /PNG, JPEG, and WebP/);
});

test("freezeJsonValue does not dump Buffer bytes into JSON", () => {
  const frozen = freezeJsonValue({ shot: PNG_1X1, nested: { raw: new Uint8Array([1, 2, 3]) } });
  assert.deepEqual(frozen.shot, { type: "bytes", bytes: PNG_1X1.length });
  assert.deepEqual(frozen.nested.raw, { type: "bytes", bytes: 3 });
  assert.equal(JSON.stringify(frozen).includes("137"), false);
});

test("mcpContentFromHostEdit emits text then image like Figma", () => {
  const result = {
    id: "h00",
    value: { image: { observe: "image", mimeType: "image/png", bytes: PNG_1X1.length } },
    observe: [{ observe: "image", mimeType: "image/png", bytes: PNG_1X1.length }],
  };
  const mcp = mcpContentFromHostEdit(result, [{ mimeType: "image/png", bytes: PNG_1X1 }]);
  assert.equal(mcp.content[0].type, "text");
  const payload = JSON.parse(mcp.content[0].text);
  assert.equal(payload.id, "h00");
  assert.equal(payload.observe[0].bytes, PNG_1X1.length);
  assert.doesNotMatch(mcp.content[0].text, /iVBORw0KGgo/);
  assert.equal(mcp.content[1].type, "image");
  assert.equal(mcp.content[1].mimeType, "image/png");
  assert.equal(mcp.content[1].data, PNG_1X1.toString("base64"));
});
