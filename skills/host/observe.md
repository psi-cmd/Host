# Host observations

{{#host_no_ffmpeg}}Audio conversion is unavailable here because FFmpeg is missing. Use unmodified WAV or MP3.
{{/host_no_ffmpeg}}{{#host_no_sharp}}Image cropping is unavailable here because sharp is missing. Send the uncropped image.
{{/host_no_sharp}}

`host.observe.image(input)` accepts PNG/JPEG/WebP bytes, path, data URL, or screenshot result; `host.observe.audio(input)` similarly accepts WAV/MP3/FLAC/Ogg. Each returns a small JSON stub while the actual media is emitted as a sibling MCP content block. Do not return raw media buffers or base64.

FLAC and Ogg observations are converted to mono PCM16 WAV at source rate. WAV and MP3 pass through unless conversion is requested. Conversion requires ffmpeg on the Host PATH or at the path in `HOST_FFMPEG_EXE`. The source clip remains unchanged.

For A/B listening, `await host.observe.audio([original, edited])` takes a list of audio inputs and returns a flat list of stubs. Each input uses the same options. Media blocks follow input order, then requested channel order. A failed batch emits no partial audio.

For stereo analysis use `await host.observe.audio(clip, { channels: ["mid", "side", "left", "right"] })`. Request only the needed channels. This returns an array of labeled stubs and emits one mono WAV per channel in request order. Mid is (L+R)/2 and side is (L-R)/2. No independent normalization is applied. Mono sources support only mid. Omit channels for the usual single stub. Optional `format: "wav"` forces mono WAV conversion and `sampleRate: 48000` requests resampling. Use short excerpts for multiple channels.

## Image crop

```js
await host.observe.image(input, { crop: [0.5, 0, 1, 1] }); // right half
await host.observe.image(input, { crop: [400, 200, 1200, 800], unit: "px" });
```

`crop` is `[x1, y1, x2, y2]`, relative to the top-left of the original image after EXIF orientation. The default unit is `"normalized"` (0–1); `"px"` uses integer pixel edges, with exclusive right/bottom edges. Normalized edges round outward (floor left/top, ceil right/bottom). Empty, reversed, or out-of-bounds rectangles are rejected.

Only the cropped region is emitted, as PNG at its original pixel density (no resize; first frame for animated WebP). The stub and observation metadata include `width`, `height`, `sourceWidth`, `sourceHeight`, and `crop` (actual pixel edges), allowing crop-local coordinates to map back to the oriented source image. Screen coordinates may require an additional source-specific mapping. The input is not modified. Without crop, original bytes and existing metadata are unchanged.
