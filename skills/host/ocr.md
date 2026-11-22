# Host local OCR

`await host.ocr(image, { language? })` recognizes local image text through the Host-native N-API addon wrapping the platform OCR engine (currently deployed and tested on Windows via `Windows.Media.Ocr`). It does **not** send images to a model or a cloud service, and does not emit an observed image.

- `image`: PNG/JPEG image path (resolved as a Host file path, including the selected workspace), `Buffer` / `Uint8Array` / `ArrayBuffer`, an image data URL, or `{data: base64}`. Other Windows Imaging-supported formats may work as well.
- `language`: Windows OCR language tag, default `"en-US"`; e.g. `"zh-CN"`, `"ja"`. The corresponding Windows language pack must be installed. A single engine language is selected per call; no automatic multilingual combination is performed.
- Result: `{text, width, height, language, lines, words}`. Each `line` has `{text, x, y, w, h, words}`. Each `word` has `{text, x, y, w, h}`. Coordinates are **image pixel coordinates**, origin top-left, and can be fractional. `words` on the root is the flattened reading-order sequence. OCR returns text and geometry only: it does not click, interact, or infer visual semantics.

```js
const png = await page.screenshot({type: 'png'});
const ocr = await host.ocr(png);
return { text: ocr.text, firstWord: ocr.words[0] };
```

The Windows native engine does not provide calibrated confidence scores, so Host intentionally does not expose the addon's Windows `confidence: 1` as a reliable confidence metric. Recognition quality depends strongly on language, font size, and image quality.

Build the native addon after cloning/updating its Rust source or after a native toolchain update with `npm run ocr:build` from the Host repository. This requires Rust targeting MSVC on Windows; the build script installs `native/system-ocr/system-ocr.node` (an ignored generated artifact). The source is a local modification of `@napi-rs/system-ocr` 1.2.0, licensed MIT; see `native/system-ocr/README.md`.

The existing Cloudflare interstitial helper uses the same OCR core. It consumes word boxes directly and no longer starts PowerShell for OCR. Its HID window-control operations still use the separate Windows script.
