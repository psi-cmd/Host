import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeObservedAudio,
  decodeObservedImage,
  freezeJsonValue,
  mcpContentFromHostEdit,
  sniffAudioMime,
  sniffImageMime,
} from "./observe.mjs";

export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export const WAV_EMPTY = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
  0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x44, 0xac, 0x00, 0x00, 0x88, 0x58, 0x01, 0x00, 0x02, 0x00, 0x10, 0x00,
  0x64, 0x61, 0x74, 0x61, 0x00, 0x00, 0x00, 0x00,
]);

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

test("sniffAudioMime reads WAV MP3 FLAC and Ogg magic", () => {
  assert.equal(sniffAudioMime(WAV_EMPTY), "audio/wav");
  assert.equal(sniffAudioMime(Buffer.from("ID3test")), "audio/mpeg");
  assert.equal(sniffAudioMime(Buffer.from([0xff, 0xfb, 0x90, 0x64])), "audio/mpeg");
  assert.equal(sniffAudioMime(Buffer.from([0xff, 0xf1, 0x50, 0x80])), null);
  assert.equal(sniffAudioMime(Buffer.from("fLaCtest")), "audio/flac");
  assert.equal(sniffAudioMime(Buffer.from("OggStest")), "audio/ogg");
  assert.equal(sniffAudioMime(Buffer.from("not-audio")), null);
});

test("decodeObservedAudio accepts bytes, data URL, and { data }", () => {
  const fromBuf = decodeObservedAudio(WAV_EMPTY);
  assert.equal(fromBuf.mimeType, "audio/wav");
  assert.equal(fromBuf.stub.bytes, WAV_EMPTY.length);
  assert.equal(fromBuf.stub.observe, "audio");

  const fromView = decodeObservedAudio(new Uint8Array(WAV_EMPTY));
  assert.equal(fromView.mimeType, "audio/wav");

  const dataUrl = `data:audio/wav;base64,${WAV_EMPTY.toString("base64")}`;
  assert.equal(decodeObservedAudio(dataUrl).mimeType, "audio/wav");
  assert.equal(decodeObservedAudio({ data: WAV_EMPTY.toString("base64") }).mimeType, "audio/wav");
  assert.equal(decodeObservedAudio("C:/tmp/render.wav").path, "C:/tmp/render.wav");
});

test("decodeObservedAudio rejects empty and non-audio bytes", () => {
  assert.throws(() => decodeObservedAudio(Buffer.alloc(0)), /non-empty/);
  assert.throws(() => decodeObservedAudio(Buffer.from("hello")), /WAV, MP3, FLAC, and Ogg/);
});

test("freezeJsonValue does not dump Buffer bytes into JSON", () => {
  const frozen = freezeJsonValue({ shot: PNG_1X1, nested: { raw: new Uint8Array([1, 2, 3]) } });
  assert.deepEqual(frozen.shot, { type: "bytes", bytes: PNG_1X1.length });
  assert.deepEqual(frozen.nested.raw, { type: "bytes", bytes: 3 });
  assert.equal(JSON.stringify(frozen).includes("137"), false);
});

test("mcpContentFromHostEdit emits text then observed media like Figma", () => {
  const result = {
    id: "h00",
    value: { image: { observe: "image", mimeType: "image/png", bytes: PNG_1X1.length } },
    unboundResults: [{ ref: "bang[1]@L1 run windows-bash", status: 7, stdout: "out", stderr: "err" }],
    observe: [{ observe: "image", mimeType: "image/png", bytes: PNG_1X1.length }],
  };
  const mcp = mcpContentFromHostEdit(result, [{ observe: "image", mimeType: "image/png", bytes: PNG_1X1 }]);
  assert.equal(mcp.content[0].type, "text");
  const payload = JSON.parse(mcp.content[0].text);
  assert.equal(payload.id, "h00");
  assert.equal(payload.unboundResults[0].status, 7);
  assert.equal(payload.unboundResults[0].stdout, "out");
  assert.equal(payload.unboundResults[0].stderr, "err");
  assert.equal(payload.observe[0].bytes, PNG_1X1.length);
  assert.doesNotMatch(mcp.content[0].text, /iVBORw0KGgo/);
  assert.equal(mcp.content[1].type, "image");
  assert.equal(mcp.content[1].mimeType, "image/png");
  assert.equal(mcp.content[1].data, PNG_1X1.toString("base64"));
});

test("mcpContentFromHostEdit emits audio content", () => {
  const result = {
    id: "h01",
    value: { audio: { observe: "audio", mimeType: "audio/wav", bytes: WAV_EMPTY.length } },
    observe: [{ observe: "audio", mimeType: "audio/wav", bytes: WAV_EMPTY.length }],
  };
  const mcp = mcpContentFromHostEdit(result, [{ observe: "audio", mimeType: "audio/wav", bytes: WAV_EMPTY }]);
  assert.equal(mcp.content[1].type, "audio");
  assert.equal(mcp.content[1].mimeType, "audio/wav");
  assert.equal(mcp.content[1].data, WAV_EMPTY.toString("base64"));
});
