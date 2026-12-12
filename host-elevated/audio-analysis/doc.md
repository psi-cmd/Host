# MIDI editing

Keep a score on host.ns across calls. Read a file once, select notes by seconds, edit the actual note objects and audition the result. Write to a new path when comparing versions.

```js
const { midi } = await host.elevated.load("audio-analysis")
const s = host.ns.score = midi(await host.readBytes(inputPath))
return s.tracks.map((t, i) => [i, t.name, t.notes.length])
```

```js
const s = host.ns.score
const phrase = s.range(46.38, 4.42, 1)
return phrase
```

```js
const s = host.ns.score
s.range(46.38, 4.42, 1)[5].midi = 68
await host.observe.audio(s.preview({ at: 46.38, duration: 4.42, track: 1 }))
await host.writeBytes(outputPath, s.bytes())
```

Start empty with midi({ bpm: 97, ppq: 960 }) or midi() for 120 BPM and 480 PPQ. Track 0 holds tempo in new scores. Imported track indices follow the file. Keep original track objects in place to retain tempo and other events.

```js
const { midi } = await host.elevated.load("audio-analysis")
const s = host.ns.score = midi({ bpm: 97, ppq: 960 })
const lead = s.addTrack("Lead")
lead.notes.push({ time: 0, duration: 0.3, midi: 70, velocity: 84, channel: 0 })
```

- time and duration use seconds. MIDI pitch 0–127, velocity 1–127 (default 90), channel 0–15 (default 0). Edit track.notes with push, splice or filter. range(at, duration, track?) returns a sorted selection of overlapping notes including sustained notes. Removing entries from the selection does not delete them from the score.
- preview({ at, duration, track }) returns a mono WAV pitch guide, default 0–5 seconds, maximum 30 seconds. Omit track for all tracks. It ignores instruments, pedals, bends and percussion mapping.
- bytes() returns a Uint8Array. Supports format 0/1 PPQ files. Times round to ticks. Overlapping equal pitches on one channel pair in arrival order. Unpaired events remain in the file. New track names use UTF-8.
