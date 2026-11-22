# System OCR native addon (Host fork)

Derived from [`@napi-rs/system-ocr`](https://github.com/Brooooooklyn/system-ocr) v1.2.0, repository revision `8003103` (2026-11-18). Original code is MIT licensed; copyright notice in `LICENSE`.

Local adaptations:

1. Expose per-word `OcrWord` text and normalized boxes from Windows `OcrResult.Lines[].Words[]`; keep per-line boxes and reading order.
2. Use Windows `BitmapDecoder::CreateAsync` to sniff PNG/JPEG/etc for both path and bytes. Await `DataWriter.StoreAsync` before decoding the in-memory stream.
3. Return original image dimensions so Host can convert normalized word/line geometry to pixels.
4. On macOS, return empty `words` and unknown dimensions: the Host-level pixel-coordinate API is currently Windows-only.

Build/install into Host with `npm run ocr:build` from the repository root. This invokes Cargo and copies the compiled DLL as `system-ocr.node` in this directory. Neither Rust `target/` nor the compiled `.node` is checked into the source tree.

Image test fixtures under `fixtures/` are from the upstream repository tests, except `line-layout.jpg` (JPEG-encoded from the upstream PNG).
