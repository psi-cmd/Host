# Host setup

Start with [installation](../../README.md#installation) and [service configuration](../operations.md). Run `npm install` at the package root with Node.js 22. The checkout supplies its JavaScript dependencies. External applications, native builds, login sessions and remote targets depend on which features you use.

The main tested environment is Windows 10/11. Run installation and verification as the account that runs Host. A service may have a different home directory, environment or desktop from your terminal. Restart it after changing its environment. Keep credentials in the operator's ignored `secrets.env` and session data under its ignored `.cache/`. With `HOST_HOME` set, those locations belong to [the operator root](../architecture.md#package-root-and-operator-root).

## Choose the features you need

| Feature | Extra setup | Check in a Host edit |
| --- | --- | --- |
| [Local and remote profiles](profiles.md) | Git Bash, PowerShell 7, WSL, SSH or a connected target | `return host.profiles.list()` |
| [Browser launch](browser.md) | Installed Chrome or a Camoufox download | `host.ns.web = await host.browser.launch({ engine: "camoufox", reuseExistingMode: true })` |
| [CDP](cdp.md) | Chrome or Edge started with remote debugging | `return await host.cdp.list()` |
| [GUI and desktop](gui.md) | Windows, Bun and worker dependencies | `return await host.gui.status()` |
| [OCR](native.md#ocr) | Windows OCR language support and a compiled addon | `return await host.ocr(imagePath)` |
| [Image cropping](native.md#image-cropping) | Native `sharp` binding from the npm install | `await host.observe.image(imagePath, { crop: [0, 0, 0.5, 0.5] })` |
| [Audio conversion](native.md#audio-conversion) | FFmpeg for conversions and channel selection | `await host.observe.audio(clip, { format: "wav" })` |
| [Frida](native.md#frida) | Working native binding from the npm install | `return (await host.frida.list()).length` |
| [Elevated capabilities](capabilities.md) | See the per-capability guide for applications, CLI tools and account setup | `return host.elevated.list()` |

Use a local image path and a short audio clip for the media checks. The browser check opens a persistent profile. Browser launch, CDP and desktop automation are independent. You can skip all three for local shell work.

## Diagnose a missing component

- If the server cannot start, check the Node version, finish the root npm install and check [gateway settings](../operations.md) first.
- For a missing shell, inspect the profile's `available`, `reason` and `hint` fields. WSL profiles appear only for installed distributions.
- For a capability, inspect `host.elevated.doc(name)`. A failed required check blocks loading with `HOST_CAPABILITY_UNAVAILABLE`. An `optionalMissing` entry identifies a feature you can skip. Check the relevant operation too. A package check cannot confirm that an application will open, a login still works or a remote service is reachable.
