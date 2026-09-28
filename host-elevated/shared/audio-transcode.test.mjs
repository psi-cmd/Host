import assert from "node:assert/strict";
import test from "node:test";
import { transcodeAudioClip } from "./audio-transcode.mjs";

function fakeMediabunny({ valid = true, buffer = new ArrayBuffer(4) } = {}) {
  const calls = { disposed: 0, init: null, formats: [] };
  class Input { constructor(options) { this.options = options; } async dispose() { calls.disposed += 1; } }
  class BufferTarget { constructor() { this.buffer = null; } }
  class Output { constructor({ format, target }) { this.format = format; this.target = target; } }
  class FlacOutputFormat { constructor() { calls.formats.push("flac"); } }
  class WavOutputFormat { constructor() { calls.formats.push("wav"); } }
  const Conversion = {
    async init(options) {
      calls.init = options;
      return { isValid: valid, async execute() { options.output.target.buffer = buffer; } };
    },
  };
  return { calls, module: { ALL_FORMATS: ["all"], BufferTarget, Conversion, FlacOutputFormat, Input, Output, WavOutputFormat } };
}

const PROFILE = { container: "flac", codec: "flac", sampleRate: 16000, numberOfChannels: 1 };

test("transcodeAudioClip picks the container, trims, and returns the buffer", async () => {
  const { calls, module } = fakeMediabunny();
  const buffer = await transcodeAudioClip(module, { source: "src", profile: PROFILE, startSeconds: 5, endSeconds: 9, label: "Demo" });
  assert.equal(buffer.byteLength, 4);
  assert.deepEqual(calls.formats, ["flac"]);
  assert.deepEqual(calls.init.trim, { start: 5, end: 9 });
  assert.equal(calls.init.audio.sampleRate, 16000);
  assert.equal(calls.disposed, 1);
});

test("transcodeAudioClip disposes its input and names the source on failure", async () => {
  const { calls, module } = fakeMediabunny({ valid: false });
  await assert.rejects(
    transcodeAudioClip(module, { source: "src", profile: { ...PROFILE, container: "wav" }, startSeconds: 0, endSeconds: 1, label: "Demo" }),
    /Demo audio track cannot be converted to WAV/,
  );
  assert.deepEqual(calls.formats, ["wav"]);
  assert.equal(calls.disposed, 1);
});
