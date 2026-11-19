import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Write through a unique sibling temp file and rename it into place, so a
// reader never sees a half-written file and a failed write leaves no litter.

function toPath(file) {
  return file instanceof URL ? fileURLToPath(file) : String(file);
}

function tempPathFor(file) {
  return `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
}

// On Windows a rename onto a file another process has open (a reader, an
// antivirus or indexer scan) fails briefly with EPERM/EBUSY/EACCES; retry
// for about a second before giving up.
const RENAME_RETRY = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 10;
const renameDelay = (attempt) => 20 * (attempt + 1);

function renameSyncRetrying(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!RENAME_RETRY.has(error?.code) || attempt >= RENAME_ATTEMPTS - 1) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, renameDelay(attempt));
    }
  }
}

async function renameRetrying(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      if (!RENAME_RETRY.has(error?.code) || attempt >= RENAME_ATTEMPTS - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, renameDelay(attempt)));
    }
  }
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function writeFileAtomicSync(file, data, { mode } = {}) {
  const target = toPath(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = tempPathFor(target);
  try {
    fs.writeFileSync(tmp, data, mode == null ? "utf8" : { encoding: "utf8", mode });
    renameSyncRetrying(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeJsonAtomicSync(file, value, options) {
  writeFileAtomicSync(file, jsonText(value), options);
}

export async function writeJsonAtomic(file, value, { mode } = {}) {
  const target = toPath(file);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = tempPathFor(target);
  try {
    await fs.promises.writeFile(tmp, jsonText(value), mode == null ? "utf8" : { encoding: "utf8", mode });
    await renameRetrying(tmp, target);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true });
    throw error;
  }
}
