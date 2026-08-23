export function normalizeTranscriptRange(options = {}) {
  const hasStart = options.startSeconds != null;
  const hasEnd = options.endSeconds != null;
  const startSeconds = hasStart ? Number(options.startSeconds) : 0;
  const endSeconds = hasEnd ? Number(options.endSeconds) : Infinity;
  if (!Number.isFinite(startSeconds) || startSeconds < 0) throw new Error("startSeconds must be a finite non-negative number.");
  if (hasEnd && (!Number.isFinite(endSeconds) || endSeconds < 0)) throw new Error("endSeconds must be a finite non-negative number.");
  if (endSeconds < startSeconds) throw new Error("endSeconds must be greater than or equal to startSeconds.");
  return { startSeconds, endSeconds, ranged: hasStart || hasEnd };
}

export function clipSegmentsToRange(segments, options = {}) {
  const range = normalizeTranscriptRange(options);
  if (!range.ranged) return { range, segments: segments || [] };
  return {
    range,
    segments: (segments || []).filter((segment) => {
      const start = Number(segment.startSeconds ?? segment.from ?? 0);
      const end = Number(segment.endSeconds ?? segment.to ?? start);
      return end >= range.startSeconds && start <= range.endSeconds;
    }),
  };
}

function parseTimestampSeconds(value) {
  const parts = String(value || "").split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

export function clipTimestampedText(text, options = {}) {
  const range = normalizeTranscriptRange(options);
  if (!range.ranged) return { range, transcript: String(text || "") };
  const lines = String(text || "").split(/\r?\n/);
  const kept = [];
  let keepContinuation = false;
  for (const line of lines) {
    const match = /^\s*\[?((?:\d+:)?\d{1,2}:\d{2}(?:\.\d+)?)\]?\s*/.exec(line);
    if (match) {
      const seconds = parseTimestampSeconds(match[1]);
      keepContinuation = seconds != null && seconds >= range.startSeconds && seconds <= range.endSeconds;
      if (keepContinuation) kept.push(line);
    } else if (keepContinuation) {
      kept.push(line);
    }
  }
  return { range, transcript: kept.join("\n") };
}
