# Host local OCR

`await host.ocr(image, { language? })` recognizes text locally. Images stay on the machine and the call emits no observation.

- `image`: PNG/JPEG image path (resolved as a Host file path, including the selected workspace), `Buffer` / `Uint8Array` / `ArrayBuffer`, an image data URL, or `{data: base64}`. Other Windows Imaging-supported formats may work as well.
- `language`: Windows OCR language tag, default `"en-US"`; e.g. `"zh-CN"`, `"ja"`. The corresponding Windows language pack must be installed. A single engine language is selected per call; no automatic multilingual combination is performed.
- Result: `{text, width, height, language, lines, words}`. Each `line` has `{text, x, y, w, h, words}`. Each `word` has `{text, x, y, w, h}`. Coordinates are **image pixel coordinates**, origin top-left, and can be fractional. `words` on the root is the flattened reading-order sequence. OCR returns text and geometry only: it does not click, interact, or infer visual semantics.

```js
const png = await page.screenshot({type: 'png'});
const ocr = await host.ocr(png);
return { text: ocr.text, firstWord: ocr.words[0] };
```

Windows OCR does not provide calibrated confidence scores. Check uncertain words against the image. For missing OCR components, see `docs/agent-setup/native.md#ocr`.
