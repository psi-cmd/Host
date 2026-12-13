# Audio editing and listening

Load the native [AudioJS API](https://github.com/audiojs/audio) and keep the decoded source on host.ns. Reassign the namespace on reload to pick up capability changes. Save edits separately and use clone() before branching because effects edit the clip in place.

```js
host.ns.aa = await host.elevated.load("audio-analysis")
host.ns.source = await host.ns.aa.audio(await host.readBytes(inputPath))
return [host.ns.source.duration, host.ns.source.sampleRate, host.ns.source.channels]
```

In a later call, crop once in seconds. wav(clip) returns PCM16 WAV bytes. wav([clips...]) returns an ordered array of byte buffers. Rate and channels follow each edit. Leave headroom for EQ boosts. For listening, prefer short excerpts and remix(1) for mono. No automatic normalization.

```js
const { wav } = host.ns.aa
const part = host.ns.source.clone().crop({ at: 46.38, duration: 4.42 }).remix(1)
const band = part.clone().highpass(235).lowpass(1100)
const slow = part.clone().stretch(1 / 0.65)
await host.observe.audio(await wav([part, band, slow]))
```

- stretch takes a duration multiplier. pitch(2) shifts up two semitones. eq(440, -6, 2) cuts 440 Hz by 6 dB with Q 2.
- deconstruct(0, -Infinity, -Infinity) emphasizes tonal material. The three gains in dB control tonal, noise and transient components. These are estimates and can remove real notes.
- Use await part.read() for per-channel sample arrays or await part.stat("rms") for level. await part.stat("notes") returns pitch candidates in local clip time. Keep the source offset and account for stretch before editing MIDI. Optional plugins such as chords and key are not bundled here.
- Compare a score against a source with await host.observe.audio([await wav(part), score.preview({ at: 46.38, duration: 4.42, track: 1 })]).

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
