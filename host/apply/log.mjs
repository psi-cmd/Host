import crypto from "node:crypto";
import path from "node:path";
import { listBangApis } from "../bang.mjs";
import { hostCachePath } from "../cache-paths.mjs";
import { openLog } from "../store.mjs";
import { currentTraceId } from "../../shared/telemetry.mjs";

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
  ["gui", /\bhost\.gui\b/],
  ["desktop", /\bhost\.desktop\b/],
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

function applyLog(file = hostApplyLogFile()) {
  return openLog(file, { rotateBytes: hostApplyLogMaxBytes() });
}

/** Archived logs, oldest first. The live log is not included. */
export function listHostApplyLogArchives(file = hostApplyLogFile()) {
  return applyLog(file).archives();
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

// Appends are ordered across log files too, so flushHostApplyLog() covers every
// entry logged so far even when HOST_APPLY_LOG_FILE changes between entries.
function appendLogEntry(entry) {
  const log = applyLog();
  writeChain = writeChain
    .then(() => log.append(entry))
    .catch((error) => {
      console.error(`Failed to write host apply log ${log.file}:`, error);
    });
  return writeChain;
}

export function logHostApply(fields = {}) {
  if (fields.event === "host_apply_yield") {
    if (!hostApplyLogEnabled()) return Promise.resolve();
    return appendLogEntry({ event: fields.event, at: new Date().toISOString(), id: fields.id, execution: fields.execution });
  }
  if (!hostApplyLogEnabled()) return Promise.resolve();
  const entry = buildHostApplyEntry(fields);
  if (fields.execution) entry.execution = fields.execution;
  if (fields.trace) entry.trace = fields.trace;
  // With tracing on, the MCP request's trace id ties this record to its spans.
  const traceId = currentTraceId();
  if (traceId) entry.traceId = traceId;
  return appendLogEntry(entry);
}

export function logHostReadme(fields = {}) {
  if (!hostApplyLogEnabled()) return Promise.resolve();
  return appendLogEntry(buildHostReadmeEntry(fields));
}

export async function readLastHostApplyAt(flowId) {
  const id = String(flowId ?? "").trim();
  if (!id) return 0;
  const needle = JSON.stringify(id);
  // A flow that has been idle since the last rotation lives in the newest
  // archive; older archives are not searched.
  const entries = applyLog().readBackward({ archives: 1, lineFilter: (line) => line.includes(needle) });
  for await (const entry of entries) {
    if (entry?.event !== "host_apply" || entry?.id !== id) continue;
    const at = Date.parse(entry.at);
    return Number.isFinite(at) ? at : 0;
  }
  return 0;
}

export function flushHostApplyLog() {
  return writeChain;
}
