# youtube-observer internals

How the capability is implemented. The contract agents read is `doc.md`.

The factory talks to Innertube and googlevideo from the Host Node process. It never attaches Chrome DevTools, opens a watch tab or waits on `movie_player`, and it has no CDP fallback.

## Player request

The player response comes from `POST /youtubei/v1/player`, tried as the ANDROID client, then IOS, and as WEB when the captured `YOUTUBE_COOKIE` is logged in.

## Frames

Plain HTTPS is used only when Innertube returns a non-SABR URL whose height meets the requested quality. Otherwise BgUtils/YouTube.js bootstrap the playback session, and googlevideo's `SabrStreamingAdapter` owns SABR request construction and negotiated state: contexts, playback cookies, redirects, reloads, protection status and server backoff. A small headless player adapter supplies the requested timestamp as `clientAbrState.playerTimeMs`. The `SabrUmpProcessor` returns complete target media segments, which the observer submits together to the media process pool. The worker decodes frames with Mediabunny and encodes JPEG with Sharp. The Host turns the returned JPEG bytes into transient data URLs.

There is deliberately no custom buffered-range hole rewrite and no parallel SABR control plane: the upstream adapter owns that state.

## Audio

`audio` uses the same upstream SABR transport with the selected audio format as the active track, fetches complete source segments covering the requested interval, and encodes the clip (WAV for speech, FLAC for music). The result's provenance describes the SABR source.
The server can return the preceding segment for a seek at a segment boundary. A follow-up seek goes one millisecond past the returned end, and collection stops when returned segments stop extending coverage. The transcode trims on the WebM input's original timeline.

## Media processes

YouTube and Bilibili share a pool of up to two reusable processes, with one job per process. Media bytes travel over binary IPC. The Host owns the queue and execution deadlines and terminates the assigned process when execution times out. A queued timeout drops just that job. The pool reuses the slot once the process has exited. The default deadline is 30 seconds from submission, independent of the outer apply budget. SABR frame batches have an eight-second limit per segment and a total budget scaled to the segment count.

## Transcript

Cues are parsed internally and rendered into one canonical timestamped string; the parsed cue arrays are not part of the public payload. Range selection happens on cue boundaries before serialization.
