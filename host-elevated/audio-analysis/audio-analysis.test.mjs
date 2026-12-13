import { test } from "node:test";
import assert from "node:assert/strict";
import smf from "midi-file";
import create from "./create.mjs";

const { audio, wav, midi } = await create();

test("AudioJS edits use independent clips and return ordered PCM16 previews", async () => {
  const score = midi();
  score.addTrack("A4", [{ time: 0, duration: 1, midi: 69 }]);
  const source = await audio(score.preview({ duration: 1 }));
  const clip = source.clone().crop({ at: 0.25, duration: 0.5 });
  const variants = await wav([clip, clip.clone().highpass(3000), clip.clone().stretch(1.5)]);
  assert.equal(source.duration, 1);
  assert.equal(clip.duration, 0.5);
  assert.deepEqual(variants[0], await wav(clip));
  const [dry, filtered, slow] = await Promise.all(variants.map(bytes => audio(bytes)));
  assert.equal(dry.sampleRate, 32000);
  assert.equal(dry.duration, 0.5);
  assert.equal(slow.duration, 0.75);
  assert.ok(await filtered.stat("rms") < 0.1 * await dry.stat("rms"));
  const [samples] = await slow.read();
  const crossings = samples.reduce((n, x, i) => n + (x > 0 && samples[i - 1] <= 0), 0);
  assert.ok(Math.abs(crossings / slow.duration - 440) < 12);
  assert.equal(Buffer.from(variants[0]).readUInt16LE(34), 16);
});

test("create, audition, edit through a range, remove and export notes", () => {
  const s = midi({ bpm: 97, ppq: 960 });
  const lead = s.addTrack("旋律", [{ midi: 68, time: 1, duration: 0.5 }]);
  s.addTrack("Bass", [{ midi: 40, time: 1, duration: 1 }]);
  const [n] = s.range(1.2, 0.1, 1);
  assert.equal(n, lead.notes[0]);
  n.midi++;
  const wav = s.preview({ at: 1.2, duration: 0.1, track: 1 });
  assert.equal(wav.length, 6444);
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.ok(wav.subarray(44).some(Boolean));
  const copy = midi(s.bytes());
  assert.equal(copy.tracks[1].name, "旋律");
  assert.equal(copy.tracks[1].notes[0].midi, 69);
  assert.ok(Math.abs(copy.tracks[1].notes[0].time - 1) < 0.001);
  copy.tracks[1].notes.splice(0, 1);
  assert.deepEqual(midi(copy.bytes()).range(1.2, 0.1).map(n => n.midi), [40]);
});

test("preserve tempo changes, release velocity, controllers, text, order and trailing silence", () => {
  const file = { header: { format: 1, numTracks: 2, ticksPerBeat: 480 }, tracks: [
    [{ type: "setTempo", microsecondsPerBeat: 1000000, deltaTime: 480 },
     { type: "endOfTrack", deltaTime: 480 }],
    [{ type: "noteOn", channel: 2, noteNumber: 60, velocity: 80, deltaTime: 240 },
     { type: "controller", channel: 2, controllerType: 64, value: 127, deltaTime: 0 },
     { type: "marker", text: "AM", deltaTime: 240 },
     { type: "noteOff", channel: 2, noteNumber: 60, velocity: 35, deltaTime: 240 },
     { type: "endOfTrack", deltaTime: 720 }]
  ] };
  const bytes = Uint8Array.from(smf.writeMidi(file));
  const s = midi(bytes);
  const [n] = s.tracks[1].notes;
  assert.equal(n.time, 0.25);
  assert.equal(n.duration, 0.75);
  assert.deepEqual(s.bytes(), bytes);
  n.duration = 1.25;
  assert.equal(midi(s.bytes()).tracks[1].notes[0].duration, 1.25);
});

test("reject invalid edits, preview windows and unsupported timing", () => {
  const s = midi();
  s.addTrack("Lead", [{ midi: 128, time: 0, duration: 1 }]);
  assert.throws(() => s.bytes(), /midi/);
  assert.throws(() => s.preview({ duration: 31 }), /30/);
  const bytes = midi().bytes();
  bytes[12] = 0xe7;
  assert.throws(() => midi(bytes), /PPQ/);
});
