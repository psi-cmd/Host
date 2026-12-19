# Bilibili observer

## Local Whisper adapter

Create the ignored `whisper.local.mjs` beside `runtime.mjs` at the location reported by `adapterPath`. Implement the following export with the installed speech recognition backend.

    export async function transcribe(audioPath, { language, onStage, onSegment }) {
      // audioPath is a complete local file in the Host process's native path syntax.
      // Map paths and launch the local backend as needed; do not download from Bilibili.
      onStage("loading_model");
      // load the backend, then:
      onStage("transcribing");
      // For each segment: onSegment({ start: seconds, end: seconds, text: string });
      // Return { language: actualLanguage, languageProbability?: number }.
      // Reject on failure; resolve only when all segments have been emitted.
    }

The adapter owns local runtime, model, device and path conversion. It must not use apply-scoped Host APIs because jobs outlive the apply. It may use Node child_process and local helper files (whisper.local.py is also ignored). The module is loaded only on a new Whisper job, so other capabilities and existing cached results work without it. No additional environment variables are required.

## Media reads

Both frames and audio use the [shared media process pool](../youtube-observer/DEVELOPMENT.md#media-processes). In the worker, the DASH reader races the selected representation's primary and backup URLs for the first valid HTTP 206 range, cancels losing requests, reuses the winner, and fails over on later read errors. If all candidates fail, the error includes each CDN hostname and underlying failure. Frame requests share one read per referenced fragment. Whisper jobs use the same DASH reader and write the original audio to a temporary local file for the adapter. Temporary audio is removed when a job settles.
