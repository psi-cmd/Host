# Native and media components

Jump to [`HOST_OCR_UNAVAILABLE`](#ocr),
[`HOST_SHARP_UNAVAILABLE`](#image-cropping), [`HOST_FFMPEG_UNAVAILABLE`](#audio-conversion)
or [`HOST_FRIDA_UNAVAILABLE`](#frida).

## OCR

Host's pixel-coordinate OCR API currently targets Windows. Install Rust with Cargo and a Windows MSVC build environment (Visual Studio Build Tools with C++ and the Windows SDK). Check `cargo --version`, then run `npm run ocr:build` from the Host package root. The build installs `native/system-ocr/system-ocr.node`. See the [addon notes](../../native/system-ocr/README.md) for platform limitations.

Install the OCR language component for the requested language in Windows. The default is `en-US`. To test from a Host workspace rooted at the checkout, run the following edit.

```js
return await host.ocr("native/system-ocr/fixtures/line-layout.png", { language: "en-US" })
```

If you receive `HOST_OCR_UNAVAILABLE`, check the addon first. A missing language needs Windows language support. A missing or unloadable addon needs a successful native build for the machine running Host. Neither step is needed for image observation alone.

## Image cropping

The root npm install includes `sharp`. Keep its platform-specific optional packages enabled. Verify the native binding with `node -e "require('sharp')"` in the checkout. If that fails, run `npm install --include=optional` on the target platform. Plain image observation can skip cropping.

## Audio conversion

Install FFmpeg on the Host machine, for example with `winget install Gyan.FFmpeg` on Windows. Confirm `ffmpeg -version` works on the service account's PATH, or set `HOST_FFMPEG_EXE` in `secrets.env` to the absolute path of the executable. Restart the service if its environment changed.

`host.observe.audio` can pass WAV and MP3 through without FFmpeg when no conversion options are supplied. Other input types, selecting channels, requesting a sample rate or forcing WAV output require FFmpeg. For a conversion check use a short local clip and `await host.observe.audio(clip, { format: "wav" })`.

## Frida

The root npm install includes the `frida` package. Allow its native installation step in the package manager and check the binding from the checkout.

```sh
node --input-type=module -e "await import('frida')"
```

If loading fails, check the installation log and rebuild the binding for the Node version and platform running Host with `npm rebuild frida`. Verify with `return (await host.frida.list()).length`. Listing local processes needs no remote Frida endpoint. A target can separately require permission to attach or an endpoint supplied by its owner.
