const AUDIO_PROFILES = Object.freeze({
  speech: Object.freeze({
    purpose: "speech",
    defaultSeconds: 15,
    maxSeconds: 60,
    container: "wav",
    mimeType: "audio/wav",
    codec: "pcm-s16",
    sampleRate: 32000,
    numberOfChannels: 1,
    bitsPerSample: 16,
  }),
  music: Object.freeze({
    purpose: "music",
    defaultSeconds: 30,
    maxSeconds: 180,
    container: "flac",
    mimeType: "audio/flac",
    codec: "flac",
    sampleRate: 48000,
    numberOfChannels: 2,
    bitsPerSample: 16,
  }),
});

export function resolveAudioProfile(opts = {}) {
  const purpose = opts.purpose == null ? "speech" : String(opts.purpose).trim().toLowerCase();
  const profile = AUDIO_PROFILES[purpose];
  if (!profile) throw new Error('purpose must be "speech" or "music"');
  return profile;
}

export function normalizeAudioClipRange(opts = {}, durationSeconds = Infinity) {
  const profile = resolveAudioProfile(opts);
  const start = opts.startSeconds == null ? 0 : Number(opts.startSeconds);
  const end = opts.endSeconds == null ? start + profile.defaultSeconds : Number(opts.endSeconds);
  if (!Number.isFinite(start) || start < 0) throw new Error("startSeconds must be a finite non-negative number");
  if (!Number.isFinite(end) || end <= start) throw new Error("endSeconds must be a finite number greater than startSeconds");
  if (end - start > profile.maxSeconds) {
    throw new Error(profile.purpose + " audio clips are limited to " + profile.maxSeconds + " seconds per call");
  }
  const duration = Number(durationSeconds);
  if (Number.isFinite(duration) && start >= duration) throw new Error("startSeconds exceeds video duration " + duration);
  return {
    purpose: profile.purpose,
    startSeconds: start,
    endSeconds: Number.isFinite(duration) ? Math.min(end, duration) : end,
    profile,
  };
}

export function audioOutputMetadata(profile) {
  return {
    container: profile.container,
    mimeType: profile.mimeType,
    codec: profile.codec,
    sampleRate: profile.sampleRate,
    channels: profile.numberOfChannels,
    bitsPerSample: profile.bitsPerSample,
  };
}
