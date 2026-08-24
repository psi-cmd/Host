import { types as utilTypes } from "node:util";

export const DEFAULT_SEEK_MAX_CHARS = 12_000;
export const MIN_SEEK_MAX_CHARS = 256;
export const MAX_SEEK_MAX_CHARS = 100_000;

function queryLabel(query) {
  return typeof query === "string" ? JSON.stringify(query) : String(query);
}

function clipToLength(text, maxChars) {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…".slice(0, maxChars);
  let end = maxChars - 1;
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end -= 1;
  return `${text.slice(0, end)}…`;
}

function normalizeOptions(options) {
  if (options === undefined) return { maxChars: DEFAULT_SEEK_MAX_CHARS };
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("String.prototype.seek options must be an object.");
  }
  const keys = Object.keys(options);
  const unknown = keys.find((key) => key !== "maxChars");
  if (unknown) throw new TypeError(`String.prototype.seek unknown option ${JSON.stringify(unknown)}.`);
  const maxChars = Object.prototype.hasOwnProperty.call(options, "maxChars")
    ? options.maxChars
    : DEFAULT_SEEK_MAX_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < MIN_SEEK_MAX_CHARS || maxChars > MAX_SEEK_MAX_CHARS) {
    throw new RangeError(
      `String.prototype.seek maxChars must be an integer from ${MIN_SEEK_MAX_CHARS} to ${MAX_SEEK_MAX_CHARS}.`,
    );
  }
  return { maxChars };
}

function normalizeQueries(patterns) {
  const values = Array.isArray(patterns) ? patterns : [patterns];
  if (values.length === 0) throw new TypeError("String.prototype.seek requires at least one query.");
  return values.map((query, index) => {
    if (typeof query === "string") {
      if (query.length === 0) throw new TypeError(`String.prototype.seek query ${index + 1} must not be empty.`);
      return { index, label: queryLabel(query), iterator: literalMatches(query) };
    }
    if (utilTypes.isRegExp(query)) {
      return { index, label: queryLabel(query), iterator: regexMatches(query) };
    }
    throw new TypeError(`String.prototype.seek query ${index + 1} must be a string or RegExp.`);
  });
}

function literalMatches(needle) {
  return function* findLiteral(text) {
    let from = 0;
    while (from <= text.length) {
      const start = text.indexOf(needle, from);
      if (start < 0) return;
      const end = start + needle.length;
      yield { start, end };
      from = end;
    }
  };
}

function advanceStringIndex(text, index, unicode) {
  if (!unicode || index >= text.length) return index + 1;
  const first = text.charCodeAt(index);
  if (first < 0xd800 || first > 0xdbff || index + 1 >= text.length) return index + 1;
  const second = text.charCodeAt(index + 1);
  return second >= 0xdc00 && second <= 0xdfff ? index + 2 : index + 1;
}

function regexMatches(input) {
  const flags = input.flags.includes("g") ? input.flags : `${input.flags}g`;
  const matcher = new RegExp(input.source, flags);
  const unicode = flags.includes("u") || flags.includes("v");
  return function* findRegex(text) {
    matcher.lastIndex = 0;
    while (true) {
      const match = matcher.exec(text);
      if (!match) return;
      const start = match.index;
      const end = start + match[0].length;
      yield { start, end };
      if (match[0].length === 0) {
        if (matcher.lastIndex >= text.length) return;
        matcher.lastIndex = advanceStringIndex(text, matcher.lastIndex, unicode);
      }
    }
  };
}

function safeStart(text, index) {
  if (
    index > 0 &&
    index < text.length &&
    /[\uD800-\uDBFF]/.test(text[index - 1]) &&
    /[\uDC00-\uDFFF]/.test(text[index])
  ) {
    return index + 1;
  }
  return index;
}

function safeEnd(text, index) {
  if (
    index > 0 &&
    index < text.length &&
    /[\uD800-\uDBFF]/.test(text[index - 1]) &&
    /[\uDC00-\uDFFF]/.test(text[index])
  ) {
    return index - 1;
  }
  return index;
}

function containingLine(text, start, end) {
  const lineStart = text.lastIndexOf("\n", Math.max(-1, start - 1)) + 1;
  const anchorEnd = end > start ? end - 1 : end;
  const newline = text.indexOf("\n", anchorEnd);
  return { lineStart, lineEnd: newline < 0 ? text.length : newline + 1 };
}

function hitWindow(text, hit) {
  const { lineStart, lineEnd } = containingLine(text, hit.start, hit.end);
  return {
    start: hit.start,
    end: hit.end,
    lineStart,
    lineEnd,
    matches: [hit],
  };
}

function copyWindow(window) {
  return { ...window, matches: [...window.matches] };
}

function mergeWindows(windows) {
  const sorted = windows.map(copyWindow).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const window of sorted) {
    const previous = merged.at(-1);
    if (!previous || window.start > previous.end) {
      merged.push(window);
      continue;
    }
    previous.start = Math.min(previous.start, window.start);
    previous.end = Math.max(previous.end, window.end);
    previous.lineStart = Math.min(previous.lineStart, window.lineStart);
    previous.lineEnd = Math.max(previous.lineEnd, window.lineEnd);
    previous.matches.push(...window.matches);
  }
  return merged;
}

function lineAt(text, offset) {
  let line = 1;
  let from = 0;
  while (from < offset) {
    const next = text.indexOf("\n", from);
    if (next < 0 || next >= offset) break;
    line += 1;
    from = next + 1;
  }
  return line;
}

function missMarker(misses) {
  if (misses.length === 0) return "";
  return `@@ no matches: ${misses.map((query) => `[${query.index + 1}] ${query.label}`).join(", ")} @@`;
}

function clippedMissMarker(misses, maxChars) {
  const marker = missMarker(misses);
  if (marker.length <= maxChars) return marker;
  const prefix = "@@ no matches: ";
  const suffix = " @@";
  if (maxChars < prefix.length + suffix.length + 1) return "";
  return `${prefix}${clipToLength(marker.slice(prefix.length, -suffix.length), maxChars - prefix.length - suffix.length)}${suffix}`;
}

function renderProjection(text, windows, missText = "") {
  const sections = [];
  if (missText) sections.push(missText);
  let cursor = 0;
  for (const window of windows) {
    if (window.start > cursor) sections.push(`… ${window.start - cursor} chars omitted …`);
    const queryIndexes = [...new Set(window.matches.map((match) => match.queryIndex + 1))].sort((a, b) => a - b);
    const lineStart = lineAt(text, window.start);
    const lineEnd = lineAt(text, window.end > window.start ? window.end - 1 : window.end);
    const header = `@@ chars ${window.start}-${window.end}, lines ${lineStart}-${lineEnd}; ${window.matches.length} matches; queries ${queryIndexes.join(",")} @@`;
    sections.push(`${header}\n${text.slice(window.start, window.end)}`);
    cursor = window.end;
  }
  if (cursor < text.length) sections.push(`… ${text.length - cursor} chars omitted …`);
  return sections.join("\n\n");
}

function fits(text, windows, missText, maxChars) {
  return renderProjection(text, windows, missText).length <= maxChars;
}

function snappedBoundary(text, window, side, step, snapLines) {
  if (side === "left") {
    let boundary = safeStart(text, Math.max(0, window.start - step));
    if (snapLines && boundary < window.start) {
      const newline = text.indexOf("\n", boundary);
      if (newline >= 0 && newline + 1 < window.start) boundary = newline + 1;
    }
    return boundary;
  }
  let boundary = safeEnd(text, Math.min(text.length, window.end + step));
  if (snapLines && boundary > window.end) {
    const newline = text.lastIndexOf("\n", boundary - 1);
    if (newline >= window.end) boundary = newline + 1;
  }
  return boundary;
}

function expandOneSide(text, windows, windowIndex, side, maxStep, missText, maxChars, snapLines) {
  let low = 0;
  let high = maxStep;
  let best = windows;
  while (low <= high) {
    const step = Math.floor((low + high) / 2);
    const candidate = windows.map(copyWindow);
    const boundary = snappedBoundary(text, candidate[windowIndex], side, step, snapLines);
    if (side === "left") candidate[windowIndex].start = boundary;
    else candidate[windowIndex].end = boundary;
    const merged = mergeWindows(candidate);
    if (fits(text, merged, missText, maxChars)) {
      best = merged;
      low = step + 1;
    } else {
      high = step - 1;
    }
  }
  const progressed = best.some(
    (window, index) => window.start !== windows[index]?.start || window.end !== windows[index]?.end,
  );
  return { windows: best, progressed };
}

function expandFair(text, input, missText, maxChars, phase) {
  let windows = mergeWindows(input);
  while (true) {
    const sides = [];
    for (let index = 0; index < windows.length; index += 1) {
      const window = windows[index];
      const leftTarget = phase === "line" ? window.lineStart : 0;
      const rightTarget = phase === "line" ? window.lineEnd : text.length;
      if (window.start > leftTarget) sides.push({ index, side: "left", available: window.start - leftTarget });
      if (window.end < rightTarget) sides.push({ index, side: "right", available: rightTarget - window.end });
    }
    if (sides.length === 0) return windows;
    const slack = maxChars - renderProjection(text, windows, missText).length;
    if (slack <= 0) return windows;
    const share = Math.max(1, Math.floor(slack / sides.length));
    let progressed = false;
    for (const side of sides) {
      if (side.index >= windows.length) break;
      const windowCount = windows.length;
      const available = Math.min(side.available, share);
      const expanded = expandOneSide(
        text,
        windows,
        side.index,
        side.side,
        available,
        missText,
        maxChars,
        phase === "text",
      );
      windows = expanded.windows;
      progressed ||= expanded.progressed;
      if (windows.length !== windowCount) break;
    }
    if (!progressed) return windows;
  }
}

function nextOptional(states) {
  let selected = null;
  for (const state of states) {
    if (!state.next || state.next.done) continue;
    const value = state.next.value;
    if (
      selected === null ||
      value.start < selected.value.start ||
      (value.start === selected.value.start && state.index < selected.state.index)
    ) {
      selected = { state, value };
    }
  }
  if (!selected) return null;
  selected.state.next = selected.state.matches.next();
  return { ...selected.value, queryIndex: selected.state.index };
}

/**
 * Project query-relevant context from a JavaScript string into a bounded,
 * human-readable string. Offsets and maxChars use JavaScript UTF-16 units.
 */
export function seekText(value, patterns, options) {
  const text = String(value);
  const { maxChars } = normalizeOptions(options);
  const queries = normalizeQueries(patterns);
  const states = queries.map((query) => {
    const matches = query.iterator(text);
    return { ...query, matches, first: matches.next(), next: null };
  });
  const misses = states.filter((state) => state.first.done);
  if (misses.length === states.length) {
    return clipToLength(`No seek matches for: ${states.map((state) => state.label).join(", ")}`, maxChars);
  }
  if (misses.length === 0 && text.length <= maxChars) return text;

  const mandatory = states
    .filter((state) => !state.first.done)
    .map((state) => {
      state.next = state.matches.next();
      return hitWindow(text, { ...state.first.value, queryIndex: state.index });
    });
  let windows = mergeWindows(mandatory);
  let missText = missMarker(misses);
  if (!fits(text, windows, missText, maxChars) && misses.length > 0) {
    const withoutMisses = renderProjection(text, windows);
    const available = maxChars - withoutMisses.length - 2;
    missText = clippedMissMarker(misses, available);
  }
  if (!missText && misses.length > 0) {
    throw new RangeError("String.prototype.seek maxChars cannot contain the missing-query marker.");
  }
  if (!fits(text, windows, missText, maxChars)) {
    throw new RangeError("String.prototype.seek maxChars cannot contain the first match for every matching query.");
  }

  windows = expandFair(text, windows, missText, maxChars, "line");

  while (true) {
    const hit = nextOptional(states);
    if (!hit) break;
    const minimal = hitWindow(text, hit);
    const wholeLine = { ...minimal, start: minimal.lineStart, end: minimal.lineEnd };
    const withLine = mergeWindows([...windows, wholeLine]);
    if (fits(text, withLine, missText, maxChars)) {
      windows = withLine;
      continue;
    }
    const withMatch = mergeWindows([...windows, minimal]);
    if (fits(text, withMatch, missText, maxChars)) windows = withMatch;
  }

  windows = expandFair(text, windows, missText, maxChars, "text");
  return renderProjection(text, windows, missText);
}
