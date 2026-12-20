Direct YouTube observer that does not open a browser tab or use Chrome DevTools. Methods: frames(urlOrVideoId,times,{quality?}); audio(urlOrVideoId,{purpose?,startSeconds?,endSeconds?}); transcript(urlOrVideoId,{startSeconds?,endSeconds?}); snapshot(); closeTab().

`frames` takes 1-8 sparse timestamps, default quality hd720, and returns a transient `jpeg` data URL per frame. The calling Host apply passes each `jpeg` to its own `host.observe.image(...)` and deletes `jpeg` before returning.

`audio` fetches the source audio covering the requested interval and returns a transient `clip` for the current Host apply to pass to `host.observe.audio(...)`; delete `clip` before returning the result. `purpose:"speech"` is the default and produces mono 32 kHz 16-bit WAV with a 15 s default / 60 s maximum interval. `purpose:"music"` produces stereo 48 kHz 16-bit FLAC with a 30 s default / 180 s maximum interval. The result includes `purpose`, `range`, output format metadata and provenance; no semantic comparison or audio interpretation is performed.

`transcript` returns one timestamped transcript string in `transcript`. If outer result clipping hides a long transcript, call it again with startSeconds/endSeconds; selection happens on cue boundaries.

`frames` and `audio` can fail with `HOST_MEDIA_TIMEOUT` when media processing exceeds its deadline, or `HOST_MEDIA_WORKER_FAILED` when its process exits before returning a result.

YOUTUBE_COOKIE is read from a fresh secrets.env snapshot on each host.elevated.load(). YouTube rotates security cookies in active browser sessions, so create or refresh the dedicated frozen session with npm run secrets:youtube (it needs a debug Chrome; setup: docs/agent-setup/cdp.md); ordinary npm run secrets:chrome intentionally does not overwrite YOUTUBE_COOKIE. Then reload the capability without restarting Host. closeTab() is a no-op, and host.close() has no handle to drop.
