import fs from "node:fs";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { fileURLToPath } from "node:url";
import { writeJsonAtomicSync } from "./atomic-file.mjs";

// The two persistence shapes for Host and capability state:
// - a document: one JSON object with a `version`, rewritten atomically;
// - a log: append-only JSONL that may rotate into timestamped archives.
// Both assume a single writing process per file; there are no cross-process locks.

const READ_CHUNK_BYTES = 1024 * 1024;

function toPath(file) {
  return path.resolve(file instanceof URL ? fileURLToPath(file) : String(file));
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Open one versioned JSON document. Nothing is read or written until a method
 * is called.
 *
 * - `read()` returns the stored object, or null when the file does not exist.
 *   A stored object whose `version` differs from `version` is passed through
 *   `migrate(doc, storedVersion)` and returned with the current version. Reads
 *   never write: an upgraded document reaches disk on its next write.
 * - `update(fn)` writes `fn(read())` and returns it; `write(value)` replaces
 *   the document; `create(value)` writes only if no file exists yet (EEXIST
 *   otherwise). Every write stamps `version` and is atomic, with `mode` applied.
 */
export function openDocument(file, { version, migrate = null, mode } = {}) {
  const target = toPath(file);
  if (!Number.isInteger(version) || version < 1) {
    throw new TypeError("store document version must be a positive integer.");
  }
  if (migrate != null && typeof migrate !== "function") {
    throw new TypeError("store document migrate must be a function.");
  }

  function stamp(value) {
    if (!isPlainObject(value)) throw new TypeError(`store document ${target} must be a JSON object.`);
    const { version: _stored, ...fields } = value;
    return { version, ...fields };
  }

  function read() {
    let text;
    try {
      text = fs.readFileSync(target, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    const doc = JSON.parse(text);
    if (!isPlainObject(doc) || doc.version === version || !migrate) return doc;
    return stamp(migrate(doc, doc.version ?? null));
  }

  function write(value) {
    const doc = stamp(value);
    writeJsonAtomicSync(target, doc, { mode });
    return doc;
  }

  function update(fn) {
    return write(fn(read()));
  }

  function create(value) {
    const doc = stamp(value);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, jsonText(doc), mode == null ? { flag: "wx" } : { mode, flag: "wx" });
    return doc;
  }

  function exists() {
    return fs.existsSync(target);
  }

  function remove() {
    fs.rmSync(target, { force: true });
  }

  return Object.freeze({ file: target, version, read, update, write, create, exists, remove });
}

function archiveNamePattern(file) {
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escape(base)}-\\d{8}T\\d{6}(?:\\d{3})?Z${escape(ext)}$`);
}

// Two rotations in the same millisecond would rename onto one archive name and
// overwrite it (losing its rows), so a taken name moves to the next free
// millisecond, which keeps archives in time order.
export function archivePathFor(file, date = new Date()) {
  const ext = path.extname(file);
  for (let time = date.getTime(); ; time += 1) {
    const stamp = new Date(time).toISOString().replace(/[-:]/g, "").replace(".", "");
    const candidate = path.join(path.dirname(file), `${path.basename(file, ext)}-${stamp}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

function selectArchives(file, names) {
  const pattern = archiveNamePattern(file);
  return names.filter((name) => pattern.test(name)).sort().map((name) => path.join(path.dirname(file), name));
}

function parseLines(text, lineFilter, into) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || (lineFilter && !lineFilter(line))) continue;
    try {
      into.push(JSON.parse(line));
    } catch {
      // A malformed historical row never makes the rest of the log unreadable.
    }
  }
  return into;
}

// Scan one JSONL file backwards in chunks. Splitting on the newline byte is
// safe for UTF-8, so multibyte characters are never cut.
async function* readFileBackward(file, lineFilter) {
  let handle;
  try {
    handle = await fsp.open(file, "r");
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  try {
    let position = (await handle.stat()).size;
    let carry = Buffer.alloc(0);
    while (position > 0) {
      const length = Math.min(READ_CHUNK_BYTES, position);
      position -= length;
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, position);
      const data = carry.length ? Buffer.concat([chunk, carry]) : chunk;
      let start = 0;
      if (position > 0) {
        const newline = data.indexOf(0x0a);
        if (newline < 0) {
          carry = data;
          continue;
        }
        carry = data.subarray(0, newline);
        start = newline + 1;
      }
      const lines = data.subarray(start).toString("utf8").split(/\r?\n/);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (!line.trim() || (lineFilter && !lineFilter(line))) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        yield entry;
      }
    }
  } finally {
    await handle.close();
  }
}

// Appends to one file are serialized so concurrent writers never interleave
// partial lines, even when the file is opened more than once.
const appendChains = new Map();

/**
 * Open one append-only JSONL log. With `rotateBytes` > 0, an append that would
 * grow the live file past that size first renames it to a timestamped archive
 * (`<name>-<UTC stamp><ext>` beside it).
 *
 * - `append(entry)` is asynchronous and serialized per file; `flush()` waits
 *   for pending appends. `appendSync(entry)` is for synchronous owners; one
 *   log should use one of the two.
 * - `readBackward({ archives, lineFilter })` yields entries newest first:
 *   the live file, then up to `archives` archives (all by default), newest
 *   first. `lineFilter(line)` can skip raw lines before they are parsed.
 * - `read()` / `readSync()` return every entry oldest first, archives included.
 * - `archives()` lists archive paths, oldest first; the live file is excluded.
 * Malformed lines are skipped by every read.
 */
export function openLog(file, { rotateBytes = 0 } = {}) {
  const target = toPath(file);
  const limit = Number(rotateBytes);
  if (!Number.isFinite(limit) || limit < 0) throw new TypeError("store log rotateBytes must be a non-negative number.");
  const maxBytes = Math.floor(limit);

  function lineFor(entry) {
    return `${JSON.stringify(entry)}\n`;
  }

  function shouldRotate(size, incomingBytes) {
    return maxBytes > 0 && size > 0 && size + incomingBytes > maxBytes;
  }

  async function rotate(incomingBytes) {
    if (!maxBytes) return;
    let size = 0;
    try {
      size = (await fsp.stat(target)).size;
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (shouldRotate(size, incomingBytes)) await fsp.rename(target, archivePathFor(target));
  }

  function rotateSync(incomingBytes) {
    if (!maxBytes) return;
    let size = 0;
    try {
      size = fs.statSync(target).size;
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (shouldRotate(size, incomingBytes)) fs.renameSync(target, archivePathFor(target));
  }

  function append(entry) {
    const line = lineFor(entry);
    const run = (appendChains.get(target) ?? Promise.resolve()).then(async () => {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await rotate(Buffer.byteLength(line));
      await fsp.appendFile(target, line, "utf8");
    });
    appendChains.set(target, run.then(() => undefined, () => undefined));
    return run;
  }

  function appendSync(entry) {
    const line = lineFor(entry);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    rotateSync(Buffer.byteLength(line));
    fs.appendFileSync(target, line, "utf8");
  }

  function flush() {
    return appendChains.get(target) ?? Promise.resolve();
  }

  async function archives() {
    let names = [];
    try {
      names = await fsp.readdir(path.dirname(target));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    return selectArchives(target, names);
  }

  function archivesSync() {
    let names = [];
    try {
      names = fs.readdirSync(path.dirname(target));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    return selectArchives(target, names);
  }

  async function* readBackward({ archives: maxArchives = Infinity, lineFilter = null } = {}) {
    yield* readFileBackward(target, lineFilter);
    if (!(maxArchives > 0)) return;
    const older = (await archives()).reverse().slice(0, maxArchives);
    for (const archive of older) yield* readFileBackward(archive, lineFilter);
  }

  async function read({ lineFilter = null } = {}) {
    const entries = [];
    for (const current of [...(await archives()), target]) {
      let text = "";
      try {
        text = await fsp.readFile(current, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      parseLines(text, lineFilter, entries);
    }
    return entries;
  }

  function readSync({ lineFilter = null } = {}) {
    const entries = [];
    for (const current of [...archivesSync(), target]) {
      let text = "";
      try {
        text = fs.readFileSync(current, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      parseLines(text, lineFilter, entries);
    }
    return entries;
  }

  return Object.freeze({ file: target, rotateBytes: maxBytes, append, appendSync, flush, readBackward, read, readSync, archives });
}
