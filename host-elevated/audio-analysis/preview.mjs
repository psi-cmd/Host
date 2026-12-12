import { Buffer } from "node:buffer";

// A pitch reference only. Use the original timeline for phase and envelopes at clip boundaries.
export function preview(notes, at, duration) {
  if (duration > 30) throw new RangeError("Preview up to 30 seconds");
  const rate = 32000;
  const samples = new Float32Array(Math.ceil(rate * duration));
  for (const { midi, velocity = 90, time, duration: length } of notes) {
    const start = Math.round((time - at) * rate);
    const end = start + Math.round(length * rate);
    const phase = 2 * Math.PI * 440 * 2 ** ((midi - 69) / 12) / rate;
    for (let i = Math.max(0, start); i < Math.min(samples.length, end); i++) {
      const gain = Math.min(1, (i - start) / 128, (end - i) / 320);
      samples[i] += Math.sin(phase * (i - start)) * gain * velocity / 127;
    }
  }
  let peak = 1;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  samples.forEach((v, i) => wav.writeInt16LE(Math.round(26000 * v / peak), i * 2 + 44));
  return wav;
}
