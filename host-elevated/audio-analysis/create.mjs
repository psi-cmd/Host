import smf from "midi-file";
import audio from "audio";
import { Buffer, isUtf8 } from "node:buffer";
import { preview } from "./preview.mjs";

function integer(n, min, max, label) {
  if (!Number.isInteger(n) || n < min || n > max) throw new RangeError(label + " outside " + min + ".." + max);
  return n;
}

function clock(ppq, tempos) {
  const segments = [{ tick: 0, time: 0, step: 0.5 / ppq }];
  for (const { tick, microsecondsPerBeat } of tempos.sort((a, b) => a.tick - b.tick)) {
    const last = segments.at(-1);
    const step = integer(microsecondsPerBeat, 1, 0xffffff, "tempo") / 1e6 / ppq;
    segments.push({ tick, time: last.time + (tick - last.tick) * last.step, step });
  }
  function segment(key, value) {
    let lo = 0, hi = segments.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid][key] <= value) lo = mid;
      else hi = mid;
    }
    return segments[lo];
  }
  return {
    seconds(tick) {
      const s = segment("tick", tick);
      return s.time + (tick - s.tick) * s.step;
    },
    ticks(time) {
      const s = segment("time", time);
      return Math.round(s.tick + (time - s.time) / s.step);
    },
  };
}

function blank({ bpm = 120, ppq = 480 }) {
  const microsecondsPerBeat = integer(Math.round(60e6 / bpm), 1, 0xffffff, "tempo");
  return { header: { format: 1, ticksPerBeat: ppq }, tracks: [[{ type: "setTempo", deltaTime: 0, microsecondsPerBeat }]] };
}

function midi(input = {}) {
  if (input instanceof ArrayBuffer) input = new Uint8Array(input);
  if (typeof input !== "object" || !input || Array.isArray(input)) throw new TypeError("Expected MIDI bytes or { bpm, ppq }");
  const { header, tracks: raw } = ArrayBuffer.isView(input)
    ? smf.parseMidi(new Uint8Array(input.buffer, input.byteOffset, input.byteLength)) : blank(input);
  if (![0, 1].includes(header.format) || !header.ticksPerBeat) throw new Error("Expected PPQ MIDI format 0 or 1");
  if (!raw.length || (header.numTracks != null && raw.length !== header.numTracks)) throw new Error("Missing MIDI tracks");
  const ppq = integer(header.ticksPerBeat, 1, 32767, "ppq");
  const tempos = [];
  const sources = new WeakMap();
  const original = new WeakMap();
  const tracks = raw.map(events => {
    const track = { name: "", notes: [] };
    const source = { other: [], end: 0 };
    sources.set(track, source);
    const active = new Map();
    let tick = 0;
    events.forEach((event, order) => {
      tick += event.deltaTime;
      const item = { ...event, tick, order };
      if (event.type === "endOfTrack") { source.end = tick; return; }
      if (event.type === "setTempo") tempos.push(item);
      if (event.type === "trackName" && !source.title) {
        const bytes = Buffer.from(event.text, "latin1");
        track.name = isUtf8(bytes) ? bytes.toString() : event.text;
        source.name = track.name;
        source.title = item;
        return;
      }
      const key = event.channel * 128 + event.noteNumber;
      if (event.type === "noteOn") {
        if (!active.has(key)) active.set(key, []);
        active.get(key).push(item);
        return;
      }
      if (event.type === "noteOff" && active.get(key)?.length) {
        const on = active.get(key).shift();
        const note = { midi: on.noteNumber, channel: on.channel, velocity: on.velocity };
        original.set(note, { on, off: item });
        track.notes.push(note);
      } else source.other.push(item);
    });
    for (const queue of active.values()) source.other.push(...queue);
    return track;
  });
  const { seconds, ticks } = clock(ppq, tempos);
  for (const track of tracks) {
    for (const note of track.notes) {
      const { on, off } = original.get(note);
      note.time = seconds(on.tick);
      note.duration = seconds(off.tick) - note.time;
    }
    track.notes.sort((a, b) => original.get(a).on.order - original.get(b).on.order);
  }

  function encode(track) {
    const source = sources.get(track);
    const events = [...(source?.other ?? [])];
    if (track.name || source?.title) {
      if (typeof track.name !== "string") throw new TypeError("Expected a track name");
      const text = track.name === source?.name ? source.title.text : Buffer.from(track.name).toString("latin1");
      events.push({ type: "trackName", tick: 0, order: -1, ...source?.title, text });
    }
    for (const note of track.notes) {
      const { time, duration } = note;
      const prev = original.get(note);
      const zeroLength = prev && prev.on.tick === prev.off.tick;
      if (!Number.isFinite(time) || time < 0 || !Number.isFinite(duration) || duration < 0 ||
          (duration === 0 && !zeroLength)) throw new RangeError("Invalid note time or duration");
      const start = ticks(time);
      const end = Math.max(start + (duration ? 1 : 0), ticks(time + duration));
      const shared = { channel: integer(note.channel ?? 0, 0, 15, "channel"), noteNumber: integer(note.midi, 0, 127, "midi") };
      events.push({ ...shared, type: "noteOn", tick: start, order: prev?.on.order ?? Infinity,
        velocity: integer(note.velocity ?? 90, 1, 127, "velocity") });
      events.push({ ...shared, type: "noteOff", tick: end, order: prev?.off.order ?? Infinity, velocity: prev?.off.velocity ?? 0 });
    }
    events.sort((a, b) => a.tick - b.tick || a.order - b.order);
    events.push({ type: "endOfTrack", tick: Math.max(source?.end ?? 0, events.at(-1)?.tick ?? 0) });
    let last = 0;
    for (const event of events) {
      event.deltaTime = integer(event.tick - last, 0, 0xfffffff, "deltaTime");
      last = event.tick;
    }
    return events;
  }

  function range(at, duration, track) {
    if (!Number.isFinite(at) || at < 0 || !Number.isFinite(duration) || duration <= 0) throw new RangeError("Invalid range");
    const selected = track == null ? tracks : [tracks[integer(track, 0, tracks.length - 1, "track")]];
    return selected.flatMap(t => t.notes.filter(n => n.time < at + duration && n.time + n.duration > at))
      .sort((a, b) => a.time - b.time);
  }
  return {
    ppq, tracks, range,
    addTrack(name, notes = []) {
      const track = { name, notes };
      tracks.push(track);
      return track;
    },
    bytes() {
      const numTracks = integer(tracks.length, 1, 65535, "tracks");
      return Uint8Array.from(smf.writeMidi({ header: { ...header, numTracks, format: numTracks > 1 ? 1 : header.format },
        tracks: tracks.map(encode) }, { running: false }));
    },
    preview({ at = 0, duration = 5, track } = {}) {
      return preview(range(at, duration, track), at, duration);
    },
  };
}

// Render independent edits in input order without changing the source's gain or sample rate.
async function wav(input) {
  const encode = clip => clip.encode("wav", { bitDepth: 16 });
  return Array.isArray(input) ? Promise.all(input.map(encode)) : encode(input);
}

export default async () => ({ audio, wav, midi });
