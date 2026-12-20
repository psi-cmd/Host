import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  cropObservedImage,
  decodeObservedAudio,
  decodeObservedImage,
  freezeJsonValue,
  mcpContentFromHostEdit,
  sniffAudioMime,
  sniffImageMime,
} from "./observe.mjs";
import { missingRequirement } from "./testing/requirements.mjs";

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

test("cropObservedImage uses outward normalized rounding and preserves source pixels", async () => {
  const { default: sharp } = await import("sharp");
  const raw = Buffer.from(Array.from({ length: 7 * 5 * 3 }, (_, i) => i));
  const png = await sharp(raw, { raw: { width: 7, height: 5, channels: 3 } }).png().toBuffer();
  const decoded = decodeObservedImage(png);
  const result = await cropObservedImage(decoded, [0.2, 0.3, 0.8, 0.9]);
  assert.deepEqual(result.stub, {
    observe: "image", mimeType: "image/png", bytes: result.bytes.length,
    width: 5, height: 4, sourceWidth: 7, sourceHeight: 5, crop: [1, 1, 6, 5],
  });
  const expected = Buffer.concat(Array.from({ length: 4 }, (_, i) =>
    raw.subarray(((i + 1) * 7 + 1) * 3, ((i + 1) * 7 + 6) * 3)));
  assert.deepEqual(await sharp(result.bytes).raw().toBuffer(), expected);
  assert.deepEqual((await cropObservedImage(decoded, [1, 1, 6, 5], "px")).bytes, result.bytes);
  assert.deepEqual(await sharp(decoded.bytes).raw().toBuffer(), raw);
});

test("cropObservedImage handles JPEG orientation and WebP", async () => {
  const { default: sharp } = await import("sharp");
  const raw = Buffer.from(Array.from({ length: 8 * 5 * 3 }, (_, i) => i * 7 % 256));
  const source = () => sharp(raw, { raw: { width: 8, height: 5, channels: 3 } });
  const jpeg = await source().jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const webp = await source().webp({ lossless: true }).toBuffer();
  for (const [input, width, height] of [[jpeg, 5, 8], [webp, 8, 5]]) {
    const decoded = decodeObservedImage(input);
    const result = await cropObservedImage(decoded, [1, 2, 4, 5], "px");
    assert.equal(result.stub.sourceWidth, width);
    assert.equal(result.stub.sourceHeight, height);
    assert.equal(sniffImageMime(result.bytes), "image/png");
    const oriented = await sharp(input).autoOrient().png().toBuffer();
    const expected = await sharp(oriented).extract({ left: 1, top: 2, width: 3, height: 3 }).raw().toBuffer();
    assert.deepEqual(await sharp(result.bytes).raw().toBuffer(), expected);
  }
});

test("cropObservedImage rejects invalid rectangles and units", async () => {
  const { default: sharp } = await import("sharp");
  const png = await sharp({ create: { width: 7, height: 5, channels: 3, background: "red" } }).png().toBuffer();
  const decoded = decodeObservedImage(png);
  for (const [crop, unit] of [
    [[0, 0, 0, 1]], [[0.8, 0, 0.2, 1]], [[-0.1, 0, 1, 1]], [[0, 0, 1.1, 1]],
    [[0, 0, 8, 5], "px"], [[0, 0, 3.5, 4], "px"], [[0, 0, 1, 1], "%"],
    [[0, 0, NaN, 1]], [[0, 0, , 1]], [[0, 0, 1]], [null],
  ]) {
    await assert.rejects(() => cropObservedImage(decoded, crop, unit), /crop/);
  }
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

test("missing ffmpeg affects conversions but leaves WAV passthrough available", async (t) => {
  const { prepareObservedAudio } = await import("./observe-audio.mjs");
  const decoded = { mimeType: "audio/wav", bytes: WAV_EMPTY };
  const previous = process.env.PATH, previousExe = process.env.HOST_FFMPEG_EXE;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    if (previousExe === undefined) delete process.env.HOST_FFMPEG_EXE; else process.env.HOST_FFMPEG_EXE = previousExe;
  });
  process.env.PATH = "";
  delete process.env.HOST_FFMPEG_EXE;
  assert.deepEqual(await prepareObservedAudio(decoded), [decoded]);
  await assert.rejects(prepareObservedAudio(decoded, { sampleRate: 16000 }), {
    code: "HOST_FFMPEG_UNAVAILABLE", message: /ffmpeg.*docs\/agent-setup\/native\.md/,
  });
});

test("HOST_FFMPEG_EXE selects the ffmpeg executable", async (t) => {
  const { ffmpegCommand, prepareObservedAudio } = await import("./observe-audio.mjs");
  assert.equal(ffmpegCommand({}), "ffmpeg");
  assert.equal(ffmpegCommand({ HOST_FFMPEG_EXE: "  " }), "ffmpeg");
  assert.equal(ffmpegCommand({ HOST_FFMPEG_EXE: " C:/tools/ffmpeg.exe " }), "C:/tools/ffmpeg.exe");
  const previous = process.env.HOST_FFMPEG_EXE;
  t.after(() => { if (previous === undefined) delete process.env.HOST_FFMPEG_EXE; else process.env.HOST_FFMPEG_EXE = previous; });
  process.env.HOST_FFMPEG_EXE = fileURLToPath(new URL("./missing-ffmpeg/ffmpeg.exe", import.meta.url));
  await assert.rejects(prepareObservedAudio({ mimeType: "audio/wav", bytes: WAV_EMPTY }, { sampleRate: 16000 }), {
    code: "HOST_FFMPEG_UNAVAILABLE", message: /HOST_FFMPEG_EXE/,
  });
});

test("audio observations convert FLAC once into ordered, gain-matched PCM16 channels", { skip: missingRequirement("ffmpeg") }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { prepareObservedAudio } = await import("./observe-audio.mjs");
  const input = Buffer.alloc(12);
  [1000, -1000, 1200, 400, -32768, 32767].forEach((v, i) => input.writeInt16LE(v, i * 2));
  const flac = execFileSync("ffmpeg", [
    "-v", "error", "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", "pipe:0", "-f", "flac", "pipe:1",
  ], { input, windowsHide: true });
  const decoded = decodeObservedAudio(flac);
  const [mono] = await prepareObservedAudio(decoded);
  assert.equal(mono.mimeType, "audio/wav");
  assert.equal(mono.bytes.readUInt16LE(22), 1);
  assert.equal(mono.bytes.readInt16LE(44), 0);
  assert.equal(mono.bytes.readInt16LE(46), 800);
  const channels = ["right", "side", "mid", "left"];
  const results = await prepareObservedAudio(decoded, { channels });
  assert.deepEqual(results.map(x => x.stub.channel), channels);
  assert.deepEqual(results.map(({ bytes, stub }) => {
    assert.equal(stub.bytes, 50);
    assert.equal(bytes.readUInt32LE(4), 42);
    assert.equal(bytes.readUInt32LE(24), 48000);
    assert.equal(bytes.readUInt32LE(40), 6);
    return [44, 46, 48].map(i => bytes.readInt16LE(i));
  }), [[-1000, 400, 32767], [1000, 400, -32767], [0, 800, 0], [1000, 1200, -32768]]);
  assert.equal((await prepareObservedAudio(mono))[0], mono);
  const longer = Buffer.concat([mono.bytes, Buffer.alloc(1024)]);
  longer.writeUInt32LE(longer.length - 8, 4);
  longer.writeUInt32LE(longer.length - 44, 40);
  const high = await prepareObservedAudio(decodeObservedAudio(longer), { sampleRate: 96000 });
  assert.equal(high[0].bytes.readUInt32LE(24), 96000);
  await assert.rejects(prepareObservedAudio(mono, { channels: ["side"] }), /stereo/);
  await assert.rejects(prepareObservedAudio(decoded, { channels: ["left", "left"] }), /distinct/);
  await assert.rejects(prepareObservedAudio(decoded, { sampleRate: -1 }), /sampleRate/);
});
