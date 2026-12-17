# Listening, analyzing and refining a MIDI arrangement

On December 12, 2026, an agent investigated a musical passage using a Bilibili recording, derived listening clips and MIDI arrangement revisions. The selected flow contains 37 applies, 35 without a Host-level exception and 16 containing media observations. Audio and arrangement files are not distributed with this example.

## Execution trace

Each numbered block pairs one historical `host_apply` payload with its selected output. All calls reuse the flow ID obtained from `README_FIRST()`. The surrounding prose explains decisions and omitted applies. Source and output are abridged, and private identifiers and paths are replaced by placeholders. This is an edited trace, not a replayable script.

**Apply 1** — Listen to the source and its stereo-derived channels.

```js
host.ns.b = await host.elevated.load("bilibili-observer");
let a = await host.ns.b.audio(videoId, {
  purpose: "music",
  startSeconds: 9,
  endSeconds: 12
});
return [
  await host.observe.audio(a.clip),
  await host.observe.audio(a.clip, {
    channels: ["mid", "side", "left", "right"]
  })
];

/* Output (media metadata)
5 WAV observations: original, mid, side, left, right.
294956 bytes per observation.
*/
```

Instead of describing the source solely through numerical features, Host delivers the actual listening material to the audio-capable agent.

> **Applies 2–27 omitted:** Retrieve metadata, save longer source excerpts locally, investigate video frames and prepare derived listening clips. Some extraction requests fail and are retried.

**Apply 28** — Compare the original, band-filtered and slowed listening clips.

```js
for (let n of ["01-Source", "02-Band", "03-Slow"])
  await host.observe.audio(listeningDir + n + ".wav");

/* Output (media metadata)
3 audio observations: Source, Band, Slow.
Returned value: null.
*/
```

> **Applies 29–35 omitted:** Continue editing and comparing the arrangement, including listening to the revised lead and comparison renders.

**Apply 36** — Retain an editable MIDI object and inspect the notes in a selected passage.

```js
const { midi } = await host.elevated.load("audio-analysis");
host.ns.rev5Probe = midi(await host.readBytes(ensemblePath));
return host.ns.rev5Probe.range(46.38, 4.42, 1).map(n => n.midi);

/* Output (selected output)
[70, 71, 70, 71, 70, 68, 66, 66, 61, 64, 64, 63, 63]
*/
```

**Apply 37** — Perturb one note, verify serialization, restore the original and listen to a preview.

```js
const s = host.ns.rev5Probe;
const n = s.range(46.38, 4.42, 1)[5];
n.midi++;
const { midi } = await host.elevated.load("audio-analysis");
const changed = midi(s.bytes()).range(46.38, 4.42, 1)[5].midi;
n.midi--;
await host.observe.audio(s.preview({
  at: 46.38, duration: 4.42, track: 1
}));
delete host.ns.rev5Probe;
return changed;

/* Output (selected output)
69
Audio observation: preview of the restored passage.
*/
```

The returned note is one semitone above the original pitch of 68; the in-memory edit was reverted before previewing.

## What this flow demonstrates

The agent chooses when to listen and when to use deterministic signal processing or editable MIDI objects. The final apply establishes edit/serialization behavior, not the musical correctness of the whole arrangement. Audio understanding depends on the client and model supporting the modality.

[Back to examples](README.md) · [Back to Host](../../README.md)
