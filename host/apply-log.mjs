import crypto from "node:crypto";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { listBangApis } from "./bang.mjs";
import { hostCachePath } from "./cache-paths.mjs";

export const DEFAULT_HOST_APPLY_LOG_FILE = hostCachePath("host-apply", "history.jsonl");
export const DEFAULT_HOST_APPLY_LOG_VALUE_CHARS = 8_000;

const API_PATTERNS = [
  ["run", /\bhost\.run\b/],
  ["open", /\bhost\.open\b/],
  ["close", /\bhost\.close\b/],
  ["read", /\bhost\.read\b/],
  ["write", /\bhost\.write\b/],
  ["replace", /\bhost\.replace\b/],
  ["patch", /\bhost\.patch\b/],
  ["browser", /\bhost\.browser\b/],
  ["cdp", /\bhost\.cdp\b/],
  ["frida", /\bhost\.frida\b/],
  ["elevated", /\bhost\.elevated\b/],
  ["observe", /\bhost\.observe\b/],
  ["message", /\bhost\.message\b/],
  ["task", /\bhost\.task\b/],
  ["ns", /\bhost\.ns\b/],
  ["workspace", /\bhost\.workspace\b/],
  ["mcp", /\bhost\.ns\.mcp\b|\bhost\.mcp\b/],
  ["seek", /\.seek\s*\(/],
];

export function hostApplyLogEnabled() {
  return process.env.HOST_APPLY_LOG_ENABLED !== "false";
}

export function hostApplyLogFile() {
  const raw = process.env.HOST_APPLY_LOG_FILE;
  if (raw != null && String(raw).trim() !== "") return path.resolve(String(raw).trim());
  return DEFAULT_HOST_APPLY_LOG_FILE;
}

export const DEFAULT_HOST_APPLY_LOG_MAX_BYTES = 64 * 1024 * 1024;

/** Size at which the live log is rotated into a timestamped archive; 0 disables rotation. */
export function hostApplyLogMaxBytes() {
  const n = Number(process.env.HOST_APPLY_LOG_MAX_BYTES ?? DEFAULT_HOST_APPLY_LOG_MAX_BYTES);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_HOST_APPLY_LOG_MAX_BYTES;
}

function archiveNamePattern(file) {
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escape(base)}-\\d{8}T\\d{6}(?:\\d{3})?Z${escape(ext)}$`);
}

function archivePathFor(file, date = new Date()) {
  const ext = path.extname(file);
  const stamp = date.toISOString().replace(/[-:]/g, "").replace(".", "");
  return path.join(path.dirname(file), `${path.basename(file, ext)}-${stamp}${ext}`);
}

/** Archived logs, oldest first. The live log is not included. */
export async function listHostApplyLogArchives(file = hostApplyLogFile()) {
  let names = [];
  try {
    names = await fsp.readdir(path.dirname(file));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const pattern = archiveNamePattern(file);
  return names.filter((name) => pattern.test(name)).sort().map((name) => path.join(path.dirname(file), name));
}

async function rotateIfNeeded(file, incomingBytes) {
  const limit = hostApplyLogMaxBytes();
  if (!limit) return;
  let size = 0;
  try {
    size = (await fsp.stat(file)).size;
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (size === 0 || size + incomingBytes <= limit) return;
  await fsp.rename(file, archivePathFor(file));
}

export function hostApplyLogValueChars() {
  const n = Number(process.env.HOST_APPLY_LOG_VALUE_CHARS ?? DEFAULT_HOST_APPLY_LOG_VALUE_CHARS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_HOST_APPLY_LOG_VALUE_CHARS;
}

export function previewText(value, maxChars = hostApplyLogValueChars()) {
  const text = String(value ?? "");
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_HOST_APPLY_LOG_VALUE_CHARS;
  return {
    chars: text.length,
    truncated: text.length > limit,
    text: text.length > limit ? text.slice(0, limit) : text,
  };
}

export function listHostApis(source) {
  const text = String(source ?? "");
  const found = new Set([
    ...API_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name),
    ...listBangApis(text),
  ]);
  return API_PATTERNS.map(([name]) => name).filter((name) => found.has(name));
}

export function sourceSha256(source) {
  return crypto.createHash("sha256").update(String(source ?? ""), "utf8").digest("hex");
}

function stringifyValue(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function freezeMailForLog(mail, valueChars) {
  return mail.map((item) => ({
    from: String(item?.from || ""),
    text: previewText(item?.text || "", valueChars),
  }));
}

export function buildHostApplyEntry({
  source,
  idAllocated = false,
  timeoutMs = null,
  ms = 0,
  result = null,
  error = null,
  mail = [],
  readmeReceipt = null,
  effectiveManualSha256 = null,
  receiptManualSha256 = null,
  valueChars = hostApplyLogValueChars(),
} = {}) {
  const text = String(source ?? "");
  const ok = error == null;
  const id = result?.id ?? error?.sessionId ?? null;
  const entry = {
    at: new Date().toISOString(),
    pid: process.pid,
    event: "host_apply",
    id,
    idAllocated: Boolean(idAllocated),
    timeoutMs: timeoutMs == null ? null : Number(timeoutMs),
    ms: Number(ms) || 0,
    ok,
    error: ok ? null : error instanceof Error ? error.message : String(error),
    errorCode: ok ? null : typeof error?.code === "string" && error.code ? error.code : "HOST_ERROR",
    source: text,
    sourceChars: text.length,
    sourceSha256: sourceSha256(text),
    apis: listHostApis(text),
  };
  if (!ok && error?.hostTraceback) entry.traceback = String(error.hostTraceback);
  if (readmeReceipt) entry.readmeReceipt = String(readmeReceipt);
  if (effectiveManualSha256) entry.effectiveManualSha256 = String(effectiveManualSha256);
  if (receiptManualSha256) entry.receiptManualSha256 = String(receiptManualSha256);
  if (ok && result) {
    entry.value = previewText(stringifyValue(result.value), valueChars);
    if (Array.isArray(result.mail) && result.mail.length > 0) entry.mail = freezeMailForLog(result.mail, valueChars);
    if (Array.isArray(result.logs) && result.logs.length > 0) {
      entry.logs = previewText(result.logs.map((item) => String(item)).join("\n"), valueChars);
    }
    if (Array.isArray(result.observe) && result.observe.length > 0) {
      entry.observe = result.observe.map((item) => ({
        mimeType: item?.mimeType || "",
        bytes: Number(item?.bytes) || 0,
      }));
    }
  }
  if (!ok && Array.isArray(mail) && mail.length > 0) entry.mail = freezeMailForLog(mail, valueChars);
  return entry;
}

export function buildHostReadmeEntry({ id, full, effectiveManualSha256 } = {}) {
  return {
    at: new Date().toISOString(),
    pid: process.pid,
    event: "README_FIRST",
    id: id == null ? null : String(id),
    mode: full ? "full" : "pinned",
    effectiveManualSha256: effectiveManualSha256 == null ? null : String(effectiveManualSha256),
  };
}

let writeChain = Promise.resolve();

// Serialize appends so concurrent applies never interleave partial lines.
function appendLogEntry(entry) {
  const file = hostApplyLogFile();
  const line = `${JSON.stringify(entry)}\n`;
  writeChain = writeChain.then(() =>
    fsp
      .mkdir(path.dirname(file), { recursive: true })
      .then(() => rotateIfNeeded(file, Buffer.byteLength(line)))
      .then(() => fsp.appendFile(file, line, "utf8"))
      .catch((error) => {
        console.error(`Failed to write host apply log ${file}:`, error);
      }),
  );
  return writeChain;
}

export function logHostApply(fields = {}) {
  if (!hostApplyLogEnabled()) return Promise.resolve();
  return appendLogEntry(buildHostApplyEntry(fields));
}

export function logHostReadme(fields = {}) {
  if (!hostApplyLogEnabled()) return Promise.resolve();
  return appendLogEntry(buildHostReadmeEntry(fields));
}

// Scan a JSONL file backwards in chunks. Splitting on the newline byte is safe
// for UTF-8, so multibyte characters are never cut.
async function findLastApplyAt(file, id) {
  let handle;
  try {
    handle = await fsp.open(file, "r");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const needle = JSON.stringify(id);
    let position = (await handle.stat()).size;
    let carry = Buffer.alloc(0);
    while (position > 0) {
      const length = Math.min(1024 * 1024, position);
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
        if (!line.includes(needle)) continue;
        try {
          const entry = JSON.parse(line);
          if (entry?.event !== "host_apply" || entry?.id !== id) continue;
          const at = Date.parse(entry.at);
          return Number.isFinite(at) ? at : 0;
        } catch {
          // Ignore malformed historical rows and continue searching backward.
        }
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}

export async function readLastHostApplyAt(flowId) {
  const id = String(flowId ?? "").trim();
  if (!id) return 0;
  const file = hostApplyLogFile();
  const current = await findLastApplyAt(file, id);
  if (current != null) return current;
  // A flow that has been idle since the last rotation lives in the newest archive.
  const newestArchive = (await listHostApplyLogArchives(file)).at(-1);
  return newestArchive ? (await findLastApplyAt(newestArchive, id)) ?? 0 : 0;
}

export function flushHostApplyLog() {
  return writeChain;
}
