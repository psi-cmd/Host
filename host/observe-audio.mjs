import { spawn } from "node:child_process";
import { HostError } from "./errors.mjs";
import { audioStub } from "./observe.mjs";

const projections = new Map([
  ["mid", (l, r) => (l + r) / 2],
  ["side", (l, r) => (l - r) / 2],
  ["left", (l) => l],
  ["right", (_, r) => r],
]);

/** HOST_FFMPEG_EXE when set, otherwise ffmpeg from PATH. */
export function ffmpegCommand(env = process.env) {
  return env.HOST_FFMPEG_EXE?.trim() || "ffmpeg";
}

// Decode once per observation. Force the demuxer for untrusted input bytes.
function decodePcm({ bytes, mimeType }, rate, mono) {
  const format = { "audio/flac": "flac", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/wav": "wav" }[mimeType];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegCommand(), [
      "-v", "error", "-xerror", "-f", format, "-i", "pipe:0", "-map", "0:a:0",
      ...(rate ? ["-ar", String(rate)] : []), ...(mono ? ["-ac", "1"] : []),
      "-c:a", "pcm_s16le", "-bitexact", "-f", "wav", "pipe:1",
    ], { windowsHide: true, timeout: 30000 });
    const chunks = [];
    let size = 0, error = "";
    child.on("error", (cause) => reject(cause.code === "ENOENT"
      ? new HostError("HOST_FFMPEG_UNAVAILABLE",
        "Audio conversion requires ffmpeg on the Host PATH or its path in HOST_FFMPEG_EXE (see docs/agent-setup/native.md). Unmodified WAV and MP3 can be observed without conversion.",
        { cause })
      : cause));
    child.stdin.on("error", (err) => { if (err.code !== "EPIPE") reject(err); });
    child.stderr.on("data", (chunk) => { if (error.length < 1024) error += chunk; });
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) {
        child.kill();
        reject(new Error("Decoded audio exceeds 64 MiB; use a shorter clip."));
      } else chunks.push(chunk);
    });
    child.on("close", (code, signal) => {
      if (code !== 0) reject(new Error("Audio conversion failed: " + (error.trim() || signal || code)));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(bytes);
  });
}

function wav(bytes, channel) {
  const mimeType = "audio/wav";
  const stub = audioStub(mimeType, bytes.length);
  if (channel) stub.channel = channel;
  return { bytes, mimeType, stub };
}

export async function prepareObservedAudio(decoded, opts = {}) {
  const { channels, sampleRate, format, normalize } = opts;
  if (format != null && format !== "wav") throw new Error("Only format: 'wav' is supported.");
  if (normalize) throw new Error("Audio normalization is not supported.");
  if (sampleRate != null && (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000)) {
    throw new Error("sampleRate must be an integer from 8000 to 192000.");
  }
  if (channels != null && (!Array.isArray(channels) || !channels.length || channels.length > 4 ||
      new Set(channels).size !== channels.length || !Array.from(channels).every(c => projections.has(c)))) {
    throw new Error("channels must be a nonempty list of distinct mid, side, left, right values.");
  }
  if (!channels && !sampleRate && !format && ["audio/wav", "audio/mpeg"].includes(decoded.mimeType)) {
    return [decoded];
  }
  let pcm = await decodePcm(decoded, sampleRate, !channels);
  // FFmpeg writes WAVE_FORMAT_EXTENSIBLE above 48 kHz. Collapse the
  // extension in-place before finalizing the pipe's unknown chunk lengths.
  const count = pcm.length >= 44 ? pcm.readUInt16LE(22) : 0;
  if (count !== 1 && count !== 2) throw new Error("Expected mono or stereo audio.");
  if (pcm.readUInt16LE(20) === 0xfffe && pcm.readUInt32LE(16) === 40) {
    pcm.copy(pcm, 24, 0, 36);
    pcm = pcm.subarray(24);
    pcm.writeUInt32LE(16, 16);
    pcm.writeUInt16LE(1, 20);
  }
  if (pcm.length <= 44 || pcm.toString("ascii", 36, 40) !== "data" || pcm.readUInt16LE(20) !== 1) {
    throw new Error("Expected nonempty PCM16 audio.");
  }
  pcm.writeUInt32LE(pcm.length - 8, 4);
  pcm.writeUInt32LE(pcm.length - 44, 40);
  if (!channels) return [wav(pcm)];
  if (count === 1) {
    if (channels.length === 1 && channels[0] === "mid") return [wav(pcm, "mid")];
    throw new Error("left, right and side require a stereo source.");
  }
  const rate = pcm.readUInt32LE(24);
  return Array.from(channels, (channel) => {
    const mix = projections.get(channel);
    const out = Buffer.allocUnsafe(44 + (pcm.length - 44) / 2);
    pcm.copy(out, 0, 0, 44);
    out.writeUInt32LE(out.length - 8, 4);
    out.writeUInt16LE(1, 22);
    out.writeUInt32LE(rate * 2, 28);
    out.writeUInt16LE(2, 32);
    out.writeUInt32LE(out.length - 44, 40);
    for (let i = 44, j = 44; i < pcm.length; i += 4, j += 2) {
      out.writeInt16LE(Math.trunc(mix(pcm.readInt16LE(i), pcm.readInt16LE(i + 2))), j);
    }
    return wav(out, channel);
  });
}
