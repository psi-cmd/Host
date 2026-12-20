# Set up or repair a Host dependency

For an agent setting up or troubleshooting a specific feature. Start with the error code or
the missing requirement. Open only the matching guide. For initial installation
see the [README](../../README.md#installation). If the service itself is down,
start with [Operations](../operations.md#verification).

## Find the failing component

| Error or symptom | Guide | First check |
| --- | --- | --- |
| `PROFILE_UNAVAILABLE` or a missing target | [Profiles](profiles.md) | Inspect `available`, `reason` and `hint` in `host.profiles.list()`. |
| `HOST_BROWSER_UNAVAILABLE` | [Browser](browser.md) | Identify the requested engine or a missing input dependency. |
| `HOST_CDP_UNAVAILABLE` | [CDP](cdp.md) | Check the running browser's debugging endpoint and port. |
| `HOST_GUI_UNAVAILABLE` | [GUI and desktop](gui.md) | Check the Windows session, Bun and worker dependencies. |
| `HOST_OCR_UNAVAILABLE` | [OCR](native.md#ocr) | Distinguish the native addon from the requested Windows language pack. |
| `HOST_SHARP_UNAVAILABLE` | [Image cropping](native.md#image-cropping) | Check whether Node can load the platform binding. |
| `HOST_FFMPEG_UNAVAILABLE` | [Audio conversion](native.md#audio-conversion) | Check FFmpeg on the service account's PATH. |
| `HOST_FRIDA_UNAVAILABLE` | [Frida](native.md#frida) | Check the native binding for the running Node version. |
| `HOST_CAPABILITY_UNAVAILABLE` or a missing login | [Capabilities](capabilities.md) | Read `host.elevated.doc(name)` and the error's `details.missing`. |

## Apply the smallest repair

1. Identify the account, machine and installation running the failing component.
   A service can have a different home directory, PATH or desktop from your terminal.
   Run package commands from the package root unless the guide names a subdirectory.
2. Follow the requirement's `hint` or `doc`. An `optionalMissing` item only matters
   if the requested operation needs it. Keep secrets in the operator's ignored
   `secrets.env` and sessions under its [operator root](../architecture.md#package-root-and-operator-root).
   Leave interactive sign-in and consent to the account owner.
3. Reload the affected capability or restart the service if its environment
   changed. A Host restart discards live flow state. Use the guide's check for
   the failing feature. Package availability alone cannot establish that an
   external account is signed in or a remote target is reachable.

For API usage after recovery, return to `host.doc(topic)` or `host.elevated.doc(name)`.
