# Host observations

`host.observe.image(input)` accepts PNG/JPEG/WebP bytes, path, data URL, or screenshot result; `host.observe.audio(input)` similarly accepts WAV/MP3/FLAC/Ogg. Each returns a small JSON stub while the actual media is emitted as a sibling MCP content block. Do not return raw media buffers or base64.

FLAC and Ogg observations are converted to mono PCM16 WAV at source rate. WAV and MP3 pass through unless conversion is requested. Conversion requires ffmpeg on the Host PATH. The source clip remains unchanged.

For A/B listening, `await host.observe.audio([original, edited])` takes a list of audio inputs and returns a flat list of stubs. Each input uses the same options. Media blocks follow input order, then requested channel order. A failed batch emits no partial audio.

For stereo analysis use `await host.observe.audio(clip, { channels: ["mid", "side", "left", "right"] })`. Request only the needed channels. This returns an array of labeled stubs and emits one mono WAV per channel in request order. Mid is (L+R)/2 and side is (L-R)/2. No independent normalization is applied. Mono sources support only mid. Omit channels for the usual single stub. Optional `format: "wav"` forces mono WAV conversion and `sampleRate: 48000` requests resampling. Use short excerpts for multiple channels.
