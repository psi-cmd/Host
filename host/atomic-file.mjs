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

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function writeFileAtomicSync(file, data, { mode } = {}) {
  const target = toPath(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = tempPathFor(target);
  try {
    fs.writeFileSync(tmp, data, mode == null ? "utf8" : { encoding: "utf8", mode });
    fs.renameSync(tmp, target);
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
    await fs.promises.rename(tmp, target);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true });
    throw error;
  }
}
