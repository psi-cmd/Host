export function choosePrimaryCaptionTrack(tracklist) {
  const tracks = Array.isArray(tracklist && tracklist.captionTracks) ? tracklist.captionTracks : [];
  if (!tracks.length) return null;
  const audioTracks = Array.isArray(tracklist && tracklist.audioTracks) ? tracklist.audioTracks : [];
  const audio = audioTracks.find((item) => item && item.hasDefaultTrack) || audioTracks[0] || null;

  let index = Number.isInteger(audio && audio.defaultCaptionTrackIndex) ? audio.defaultCaptionTrackIndex : -1;
  if (index < 0 || index >= tracks.length) {
    const candidates = Array.isArray(audio && audio.captionTrackIndices) ? audio.captionTrackIndices : [];
    index = candidates.find((i) => Number.isInteger(i) && tracks[i] && tracks[i].kind !== "asr") ??
      candidates.find((i) => Number.isInteger(i) && tracks[i]) ?? -1;
  }
  if (index < 0 || index >= tracks.length) {
    index = tracks.findIndex((track) => track && track.kind !== "asr");
  }
  if (index < 0) index = 0;
  return { index, track: tracks[index] };
}

export function json3ToSegments(payload) {
  const events = Array.isArray(payload && payload.events) ? payload.events : [];
  const segments = [];
  for (const event of events) {
    const pieces = Array.isArray(event && event.segs) ? event.segs : [];
    const text = pieces.map((part) => String((part && part.utf8) || "")).join("")
      .replace(/\u200b/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const startMs = Number(event.tStartMs || 0);
    const durationMs = Math.max(0, Number(event.dDurationMs || 0));
    segments.push({
      startMs,
      endMs: startMs + durationMs,
      startSeconds: startMs / 1000,
      endSeconds: (startMs + durationMs) / 1000,
      text,
    });
  }
  return segments;
}

export function formatTranscriptTimestamp(seconds) {
  const totalMs = Math.max(0, Math.round(Number(seconds || 0) * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);
  const base = h > 0
    ? String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0")
    : String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  return base + "." + String(ms).padStart(3, "0");
}

export function segmentsToTimestampedText(segments) {
  return (segments || []).map((segment) => "[" + formatTranscriptTimestamp(segment.startSeconds) + "] " + segment.text).join("\n");
}
