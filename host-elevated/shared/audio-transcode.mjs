// Transcode one trimmed audio clip into the profile's WAV/FLAC container.
// The caller passes its own `mediabunny` module and source object so each
// capability keeps its existing module resolution.
export async function transcodeAudioClip(mediabunny, { source, profile, startSeconds, endSeconds, label }) {
  const { ALL_FORMATS, BufferTarget, Conversion, FlacOutputFormat, Input, Output, WavOutputFormat } = mediabunny;
  const input = new Input({ source, formats: ALL_FORMATS });
  const target = new BufferTarget();
  const format = profile.container === "flac" ? new FlacOutputFormat() : new WavOutputFormat();
  const output = new Output({ format, target });
  try {
    const conversion = await Conversion.init({
      input,
      output,
      tracks: "primary",
      audio: {
        codec: profile.codec,
        sampleRate: profile.sampleRate,
        numberOfChannels: profile.numberOfChannels,
        forceTranscode: true,
      },
      trim: { start: startSeconds, end: endSeconds },
      tags: {},
      showWarnings: false,
    });
    if (!conversion.isValid) {
      throw new Error(`${label} audio track cannot be converted to ${profile.container.toUpperCase()}`);
    }
    await conversion.execute();
  } finally {
    await input.dispose();
  }
  if (!target.buffer) throw new Error(`${label} audio conversion produced no output`);
  return target.buffer;
}
