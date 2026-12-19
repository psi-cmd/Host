import { HostError } from "./errors.mjs";

/**
 * Codex apply-patch (V4A) parser and in-memory chunk apply.
 * Ported from openai/codex `codex-rs/apply-patch` (parser.rs, streaming_parser.rs,
 * seek_sequence.rs, lib.rs compute_replacements / apply_replacements).
 */

export const BEGIN_PATCH_MARKER = "*** Begin Patch";
export const END_PATCH_MARKER = "*** End Patch";
const ADD_FILE_MARKER = "*** Add File: ";
const DELETE_FILE_MARKER = "*** Delete File: ";
const UPDATE_FILE_MARKER = "*** Update File: ";
const MOVE_TO_MARKER = "*** Move to: ";
const EOF_MARKER = "*** End of File";
const CHANGE_CONTEXT_MARKER = "@@ ";
const EMPTY_CHANGE_CONTEXT_MARKER = "@@";
const ENVIRONMENT_ID_MARKER = "*** Environment ID:";

export class PatchParseError extends HostError {
  constructor(message, lineNumber) {
    super(
      "PATCH_PARSE_ERROR",
      lineNumber != null
        ? `invalid hunk at line ${lineNumber}, ${message}`
        : `invalid patch: ${message}`,
      { details: lineNumber != null ? { lineNumber } : undefined },
    );
    this.name = "PatchParseError";
    this.lineNumber = lineNumber;
  }
}

export class PatchApplyError extends HostError {
  constructor(message, details = {}) {
    const { code, ...rest } = details;
    super(code || "PATCH_APPLY_ERROR", message, { details: rest });
    this.name = "PatchApplyError";
    if (details.filePath != null) this.filePath = details.filePath;
    if (details.hunkIndex != null) this.hunkIndex = details.hunkIndex;
    if (details.matchMode != null) this.matchMode = details.matchMode;
    if (Array.isArray(details.matchLines)) this.matchLines = [...details.matchLines];
  }
}

const MODE = {
  NOT_STARTED: "not_started",
  STARTED: "started",
  ADD: "add",
  DELETE: "delete",
  UPDATE: "update",
  ENDED: "ended",
};

function lastChunk(hunks) {
  const hunk = hunks.at(-1);
  return hunk?.type === "update" ? hunk.chunks.at(-1) : undefined;
}

class StreamingPatchParser {
  constructor() {
    this.lineBuffer = "";
    this.lineNumber = 0;
    this.mode = MODE.NOT_STARTED;
    this.hunks = [];
    this.environmentId = undefined;
    this.updateHunkLine = 0;
  }

  ensureUpdateHunkIsNotEmpty(line) {
    const hunk = this.hunks.at(-1);
    if (hunk?.type !== "update") return;
    if (hunk.chunks.length === 0 && this.mode === MODE.UPDATE) {
      throw new PatchParseError(`Update file hunk for path '${hunk.path}' is empty`, this.updateHunkLine);
    }
    const chunk = hunk.chunks.at(-1);
    if (chunk && chunk.oldLines.length === 0 && chunk.newLines.length === 0) {
      if (line === END_PATCH_MARKER) {
        throw new PatchParseError("Update hunk does not contain any lines", this.lineNumber);
      }
      throw new PatchParseError(
        `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`,
        this.lineNumber,
      );
    }
  }

  handleHunkHeadersAndEndPatch(trimmed) {
    if (this.mode === MODE.STARTED && trimmed.startsWith(ENVIRONMENT_ID_MARKER)) {
      if (this.environmentId != null) {
        throw new PatchParseError("apply_patch environment_id cannot be specified more than once");
      }
      const environmentId = trimmed.slice(ENVIRONMENT_ID_MARKER.length).trim();
      if (!environmentId) {
        throw new PatchParseError("apply_patch environment_id cannot be empty");
      }
      this.environmentId = environmentId;
      return true;
    }
    if (trimmed === END_PATCH_MARKER) {
      this.ensureUpdateHunkIsNotEmpty(trimmed);
      this.mode = MODE.ENDED;
      return true;
    }
    if (trimmed.startsWith(ADD_FILE_MARKER)) {
      this.ensureUpdateHunkIsNotEmpty(trimmed);
      this.hunks.push({ type: "add", path: trimmed.slice(ADD_FILE_MARKER.length), contents: "" });
      this.mode = MODE.ADD;
      return true;
    }
    if (trimmed.startsWith(DELETE_FILE_MARKER)) {
      this.ensureUpdateHunkIsNotEmpty(trimmed);
      this.hunks.push({ type: "delete", path: trimmed.slice(DELETE_FILE_MARKER.length) });
      this.mode = MODE.DELETE;
      return true;
    }
    if (trimmed.startsWith(UPDATE_FILE_MARKER)) {
      this.ensureUpdateHunkIsNotEmpty(trimmed);
      this.hunks.push({
        type: "update",
        path: trimmed.slice(UPDATE_FILE_MARKER.length),
        movePath: undefined,
        chunks: [],
      });
      this.mode = MODE.UPDATE;
      this.updateHunkLine = this.lineNumber;
      return true;
    }
    return false;
  }

  pushDelta(delta) {
    for (const ch of delta) {
      if (ch === "\n") {
        let line = this.lineBuffer;
        this.lineBuffer = "";
        if (line.endsWith("\r")) line = line.slice(0, -1);
        this.lineNumber += 1;
        this.processLine(line);
      } else {
        this.lineBuffer += ch;
      }
    }
  }

  finish() {
    if (this.lineBuffer !== "") {
      let line = this.lineBuffer;
      this.lineBuffer = "";
      this.lineNumber += 1;
      if (line.trim() === END_PATCH_MARKER) {
        this.ensureUpdateHunkIsNotEmpty(line.trim());
        this.mode = MODE.ENDED;
      } else {
        this.processLine(line);
      }
    }
    if (this.mode !== MODE.ENDED) {
      throw new PatchParseError("The last line of the patch must be '*** End Patch'");
    }
    return { hunks: this.hunks, environmentId: this.environmentId };
  }

  processLine(line) {
    const trimmed = line.trim();
    switch (this.mode) {
      case MODE.NOT_STARTED:
        if (trimmed === BEGIN_PATCH_MARKER) {
          this.mode = MODE.STARTED;
          return;
        }
        throw new PatchParseError("The first line of the patch must be '*** Begin Patch'");
      case MODE.STARTED:
        if (this.handleHunkHeadersAndEndPatch(trimmed)) return;
        throw new PatchParseError(
          `'${trimmed}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
          this.lineNumber,
        );
      case MODE.ADD:
        if (this.handleHunkHeadersAndEndPatch(trimmed)) return;
        if (line.startsWith("+")) {
          const hunk = this.hunks.at(-1);
          hunk.contents += `${line.slice(1)}\n`;
          return;
        }
        throw new PatchParseError(
          `'${trimmed}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
          this.lineNumber,
        );
      case MODE.DELETE:
        if (this.handleHunkHeadersAndEndPatch(trimmed)) return;
        throw new PatchParseError(
          `'${trimmed}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
          this.lineNumber,
        );
      case MODE.UPDATE: {
        const updateLine = line.trimEnd();
        if (this.handleHunkHeadersAndEndPatch(updateLine)) return;
        const hunk = this.hunks.at(-1);
        if (!hunk || hunk.type !== "update") {
          throw new PatchParseError(
            `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`,
            this.lineNumber,
          );
        }
        const { chunks } = hunk;
        if (lastChunk(this.hunks)?.isEndOfFile) {
          if (updateLine === "") return;
          if (updateLine !== EMPTY_CHANGE_CONTEXT_MARKER && !updateLine.startsWith(CHANGE_CONTEXT_MARKER)) {
            throw new PatchParseError(
              `Expected update hunk to start with a @@ context marker, got: '${line}'`,
              this.lineNumber,
            );
          }
        }
        if (chunks.length === 0 && hunk.movePath == null && updateLine.startsWith(MOVE_TO_MARKER)) {
          hunk.movePath = updateLine.slice(MOVE_TO_MARKER.length);
          return;
        }
        const last = chunks.at(-1);
        if (
          (updateLine === EMPTY_CHANGE_CONTEXT_MARKER || updateLine.startsWith(CHANGE_CONTEXT_MARKER)) &&
          last &&
          last.oldLines.length === 0 &&
          last.newLines.length === 0
        ) {
          throw new PatchParseError(
            `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`,
            this.lineNumber,
          );
        }
        if (updateLine === EMPTY_CHANGE_CONTEXT_MARKER) {
          chunks.push({ changeContext: undefined, oldLines: [], newLines: [], isEndOfFile: false });
          return;
        }
        if (updateLine.startsWith(CHANGE_CONTEXT_MARKER)) {
          chunks.push({
            changeContext: updateLine.slice(CHANGE_CONTEXT_MARKER.length),
            oldLines: [],
            newLines: [],
            isEndOfFile: false,
          });
          return;
        }
        if (updateLine === EOF_MARKER) {
          if (last && last.oldLines.length === 0 && last.newLines.length === 0) {
            throw new PatchParseError("Update hunk does not contain any lines", this.lineNumber);
          }
          if (last) last.isEndOfFile = true;
          return;
        }
        if (line === "") {
          if (chunks.length === 0) {
            chunks.push({ changeContext: undefined, oldLines: [], newLines: [], isEndOfFile: false });
          }
          const chunk = chunks.at(-1);
          chunk.oldLines.push("");
          chunk.newLines.push("");
          return;
        }
        if (line.startsWith(" ")) {
          if (chunks.length === 0) {
            chunks.push({ changeContext: undefined, oldLines: [], newLines: [], isEndOfFile: false });
          }
          const text = line.slice(1);
          const chunk = chunks.at(-1);
          chunk.oldLines.push(text);
          chunk.newLines.push(text);
          return;
        }
        if (line.startsWith("+")) {
          if (chunks.length === 0) {
            chunks.push({ changeContext: undefined, oldLines: [], newLines: [], isEndOfFile: false });
          }
          chunks.at(-1).newLines.push(line.slice(1));
          return;
        }
        if (line.startsWith("-")) {
          if (chunks.length === 0) {
            chunks.push({ changeContext: undefined, oldLines: [], newLines: [], isEndOfFile: false });
          }
          chunks.at(-1).oldLines.push(line.slice(1));
          return;
        }
        if (last && (last.oldLines.length > 0 || last.newLines.length > 0)) {
          throw new PatchParseError(
            `Expected update hunk to start with a @@ context marker, got: '${line}'`,
            this.lineNumber,
          );
        }
        throw new PatchParseError(
          `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`,
          this.lineNumber,
        );
      }
      case MODE.ENDED:
        if (trimmed === "") return;
        throw new PatchParseError("The last line of the patch must be '*** End Patch'");
      default:
        throw new PatchParseError("The first line of the patch must be '*** Begin Patch'");
    }
  }
}

function checkStartAndEndLinesStrict(firstLine, lastLine) {
  const first = firstLine?.trim();
  const last = lastLine?.trim();
  if (first === BEGIN_PATCH_MARKER && last === END_PATCH_MARKER) return;
  if (first !== BEGIN_PATCH_MARKER) {
    throw new PatchParseError("The first line of the patch must be '*** Begin Patch'");
  }
  throw new PatchParseError("The last line of the patch must be '*** End Patch'");
}

function checkPatchBoundariesStrict(lines) {
  const first = lines[0];
  const last = lines.at(-1);
  checkStartAndEndLinesStrict(first, last);
  return lines;
}

function isHeredocOpen(line) {
  return line === "<<EOF" || line === "<<'EOF'" || line === '<<"EOF"';
}

function checkPatchBoundariesLenient(originalLines) {
  try {
    return checkPatchBoundariesStrict(originalLines);
  } catch (strictError) {
    if (
      originalLines.length >= 4 &&
      isHeredocOpen(originalLines[0]) &&
      originalLines.at(-1).endsWith("EOF")
    ) {
      return checkPatchBoundariesStrict(originalLines.slice(1, -1));
    }
    throw strictError;
  }
}

/**
 * Parse a V4A patch. Lenient mode strips a GPT-4.1-style `<<EOF` wrapper.
 * @returns {{ hunks: object[], patch: string, environmentId?: string }}
 */
export function parsePatch(patch) {
  const lines = String(patch ?? "").trim().split(/\r?\n/);
  const patchLines = checkPatchBoundariesLenient(lines);
  const text = patchLines.join("\n");
  const parser = new StreamingPatchParser();
  parser.pushDelta(text);
  const { hunks, environmentId } = parser.finish();
  return { hunks, patch: text, environmentId };
}

function normalise(value) {
  return value
    .trim()
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u00A0\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u202F\u205F\u3000]/g, " ");
}

const SEQUENCE_MATCHERS = [
  ["exact", (left, right) => left === right],
  ["trim-end", (left, right) => left.trimEnd() === right.trimEnd()],
  ["trim", (left, right) => left.trim() === right.trim()],
  ["normalized", (left, right) => normalise(left) === normalise(right)],
];

const MAX_REPORTED_MATCHES = 5;

function seekSequenceDiagnostic(lines, pattern, start, eof) {
  if (pattern.length === 0) return { index: start, secondIndex: -1, matches: [start], mode: "empty" };
  if (pattern.length > lines.length) return { index: -1, secondIndex: -1, matches: [], mode: null };
  const searchStart = eof && lines.length >= pattern.length ? lines.length - pattern.length : start;
  const last = lines.length - pattern.length;
  for (const [mode, equals] of SEQUENCE_MATCHERS) {
    const matches = [];
    for (let i = searchStart; i <= last && matches.length < MAX_REPORTED_MATCHES; i += 1) {
      let ok = true;
      for (let p = 0; p < pattern.length; p += 1) {
        if (!equals(lines[i + p], pattern[p])) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      matches.push(i);
      if (eof) break;
    }
    if (matches.length) return { index: matches[0], secondIndex: matches[1] ?? -1, matches, mode };
  }
  return { index: -1, secondIndex: -1, matches: [], mode: null };
}

/** Find `pattern` in `lines` at or after `start`. Decreasing strictness, matching Codex. */
export function seekSequence(lines, pattern, start, eof) {
  if (pattern.length === 0) return start;
  return seekSequenceDiagnostic(lines, pattern, start, eof).index;
}

function patchLinesPreview(lines, maxChars = 240) {
  const text = lines.join("\n");
  if (text.length <= maxChars) return JSON.stringify(text);
  return JSON.stringify(`${text.slice(0, maxChars)}… <${text.length - maxChars} chars omitted>`);
}

function formatLineList(numbers) {
  if (numbers.length <= 1) return String(numbers[0] ?? "");
  return `${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;
}

function previewLine(line, maxChars = 100) {
  const text = String(line ?? "");
  return JSON.stringify(text.length > maxChars ? `${text.slice(0, maxChars)}…` : text);
}

// For each ambiguous candidate, show the nearest non-blank line above it so the
// caller can pick a unique "@@ <line>" anchor or extend the leading context.
function ambiguousCandidates(lines, matches) {
  return matches.map((index) => {
    let above = index - 1;
    while (above >= 0 && !String(lines[above]).trim()) above -= 1;
    return above >= 0
      ? `  line ${index + 1}, below line ${above + 1}: ${previewLine(lines[above])}`
      : `  line ${index + 1}, at the start of the file`;
  });
}

// When nothing matches, report the candidate that matched the most leading
// pattern lines and where it first diverges.
function closestPartialMatch(lines, pattern, start) {
  let best = null;
  for (let i = Math.max(0, start); i < lines.length; i += 1) {
    let count = 0;
    while (count < pattern.length && i + count < lines.length && lines[i + count].trim() === pattern[count].trim()) count += 1;
    if (count > 0 && (!best || count > best.count)) best = { index: i, count };
    if (best?.count === pattern.length) break;
  }
  if (!best) return "";
  const at = best.index + best.count;
  return `; closest candidate at line ${best.index + 1} matches ${best.count}/${pattern.length} line(s), then expected ${previewLine(pattern[best.count])} but found ${previewLine(lines[at])} at line ${at + 1}`;
}

function computeReplacements(originalLines, filePath, chunks) {
  const replacements = [];
  let lineIndex = 0;
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    if (chunk.changeContext != null) {
      const anchor = seekSequenceDiagnostic(originalLines, [chunk.changeContext], lineIndex, false);
      if (anchor.index < 0) {
        throw new PatchApplyError(
          `update hunk ${chunkIndex + 1} in ${filePath} found 0 matches for change context ${JSON.stringify(chunk.changeContext)}`,
          { code: "PATCH_NO_CONTEXT_MATCH", filePath, hunkIndex: chunkIndex + 1 },
        );
      }
      if (anchor.secondIndex >= 0) {
        const matchLines = anchor.matches.map((index) => index + 1);
        const more = matchLines.length >= MAX_REPORTED_MATCHES ? " (and possibly more)" : "";
        throw new PatchApplyError(
          `update hunk ${chunkIndex + 1} in ${filePath} matched its "@@" anchor ${previewLine(chunk.changeContext)} at lines ${formatLineList(matchLines)}${more} using ${anchor.mode} matching. Use a unique line above the target as the anchor, or use bare "@@" with unique leading context.`,
          { code: "PATCH_AMBIGUOUS_CONTEXT_MATCH", filePath, hunkIndex: chunkIndex + 1, matchMode: anchor.mode, matchLines },
        );
      }
      lineIndex = anchor.index + 1;
    }
    if (chunk.oldLines.length === 0) {
      const insertionIdx =
        originalLines.at(-1) === "" ? originalLines.length - 1 : originalLines.length;
      replacements.push([insertionIdx, 0, [...chunk.newLines]]);
      continue;
    }
    let pattern = chunk.oldLines;
    let match = seekSequenceDiagnostic(originalLines, pattern, lineIndex, Boolean(chunk.isEndOfFile));
    let found = match.index;
    let newSlice = chunk.newLines;
    if (found < 0 && pattern.at(-1) === "") {
      pattern = pattern.slice(0, -1);
      if (newSlice.at(-1) === "") newSlice = newSlice.slice(0, -1);
      match = seekSequenceDiagnostic(originalLines, pattern, lineIndex, Boolean(chunk.isEndOfFile));
      found = match.index;
    }
    if (found < 0) {
      throw new PatchApplyError(
        `Failed to find expected lines for update hunk ${chunkIndex + 1} in ${filePath}; found 0 matches after line ${lineIndex + 1}; expected ${pattern.length} line(s) ${patchLinesPreview(pattern)}${closestPartialMatch(originalLines, pattern, lineIndex)}`,
        { code: "PATCH_NO_HUNK_MATCH", filePath, hunkIndex: chunkIndex + 1 },
      );
    }
    if (match.secondIndex >= 0) {
      throw new PatchApplyError(
        `update hunk ${chunkIndex + 1} in ${filePath} matched multiple locations at lines ${formatLineList(match.matches.map((index) => index + 1))}${match.matches.length >= MAX_REPORTED_MATCHES ? " (and possibly more)" : ""} using ${match.mode} matching. Add leading context that is unique to the target, or start the hunk with "@@ <line>" naming a unique line above it. Candidates:\n${ambiguousCandidates(originalLines, match.matches).join("\n")}`,
        {
          code: "PATCH_AMBIGUOUS_HUNK_MATCH",
          filePath,
          hunkIndex: chunkIndex + 1,
          matchMode: match.mode,
          matchLines: match.matches.map((index) => index + 1),
        },
      );
    }
    replacements.push([found, pattern.length, [...newSlice]]);
    lineIndex = found + pattern.length;
  }
  replacements.sort((a, b) => a[0] - b[0]);
  return replacements;
}

function applyReplacements(lines, replacements) {
  const next = [...lines];
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const [startIdx, oldLen, newSegment] = replacements[i];
    next.splice(startIdx, oldLen, ...newSegment);
  }
  return next;
}

export function detectNewline(text) {
  const source = String(text);
  const crlf = (source.match(/\r\n/g) || []).length;
  const lfOnly = (source.match(/(?<!\r)\n/g) || []).length;
  return crlf > lfOnly ? "\r\n" : "\n";
}

/** Apply Update File chunks. Keeps the original file's newline convention. */
export function applyChunksToText(originalContents, chunks, filePath = "file") {
  const source = String(originalContents);
  const nl = detectNewline(source);
  let originalLines = source.split(/\r?\n/);
  if (originalLines.at(-1) === "") originalLines = originalLines.slice(0, -1);
  const replacements = computeReplacements(originalLines, filePath, chunks);
  const newLines = applyReplacements(originalLines, replacements);
  if (newLines.at(-1) !== "") newLines.push("");
  return newLines.join(nl);
}
