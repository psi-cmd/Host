import fs from "node:fs";
import path from "node:path";
import { hostApplyLogFile } from "./apply-log.mjs";
import { hostCachePath } from "./cache-paths.mjs";

export const DEFAULT_HOST_MAIL_STORE_FILE = hostCachePath("host-mail", "history.jsonl");
export const DEFAULT_HOST_MAIL_HISTORY_LIMIT = 10;
export const DEFAULT_HOST_MAIL_HISTORY_PREVIEW_CHARS = 8_000;
export const MAX_HOST_MAIL_HISTORY_LIMIT = 1000;

export function hostMailStoreFile() {
  const raw = process.env.HOST_MAIL_STORE_FILE;
  if (raw != null && String(raw).trim() !== "") return path.resolve(String(raw).trim());
  return DEFAULT_HOST_MAIL_STORE_FILE;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return [];
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); }
    catch {}
  }
  return rows;
}

function backfillRows() {
  const rows = [];
  for (const entry of readJsonl(hostApplyLogFile())) {
    if (entry?.event !== "host_apply" || !entry?.id || !Array.isArray(entry.mail)) continue;
    for (const item of entry.mail) {
      const from = String(item?.from || "").trim();
      if (!from) continue;
      const preview = item?.text;
      const text = preview && typeof preview === "object" && "text" in preview
        ? String(preview.text ?? "")
        : String(preview ?? "");
      const record = { to: String(entry.id), from, text };
      if (preview && typeof preview === "object" && preview.truncated === true) record.truncated = true;
      rows.push(record);
    }
  }
  return rows;
}

export function ensureHostMailStore() {
  const file = hostMailStoreFile();
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = backfillRows();
  const body = rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "";
  const tmp = `${file}.migrate.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, body, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    if (!fs.existsSync(file)) throw error;
  }
  return file;
}

export function appendHostMail({ from, to, text }) {
  const file = ensureHostMailStore();
  fs.appendFileSync(file, `${JSON.stringify({ to: String(to), from: String(from), text: String(text) })}\n`, "utf8");
}

function normalizeHistoryOptions(options = {}) {
  if (options == null) options = {};
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("host.inbox.history expects an optional { offset, limit, from } object.");
  }
  const unknown = Object.keys(options).filter((key) => !["offset", "limit", "from"].includes(key));
  if (unknown.length) throw new TypeError(`host.inbox.history does not accept option(s): ${unknown.join(", ")}`);

  const offset = options.offset == null ? -DEFAULT_HOST_MAIL_HISTORY_LIMIT : Number(options.offset);
  if (!Number.isInteger(offset)) throw new TypeError("host.inbox.history offset must be an integer.");

  const limit = options.limit == null ? DEFAULT_HOST_MAIL_HISTORY_LIMIT : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_HOST_MAIL_HISTORY_LIMIT) {
    throw new TypeError(`host.inbox.history limit must be an integer from 0 through ${MAX_HOST_MAIL_HISTORY_LIMIT}.`);
  }

  const values = options.from == null ? null : (Array.isArray(options.from) ? options.from : [options.from]);
  const from = values == null ? null : new Set(values.map((value) => String(value || "").trim()).filter(Boolean));
  if (values != null && from.size !== values.length) throw new TypeError("host.inbox.history from must contain flow ids.");
  return { offset, limit, from };
}

export function readHostMailHistory(flowId, options = {}) {
  const id = String(flowId || "").trim();
  const { offset, limit, from } = normalizeHistoryOptions(options);
  if (!id || limit === 0) return [];
  const rows = readJsonl(ensureHostMailStore()).filter((row) =>
    String(row?.to || "") === id && (!from || from.has(String(row?.from || "")))
  );
  const start = offset < 0 ? Math.max(0, rows.length + offset) : Math.min(rows.length, offset);
  const selected = rows.slice(start, start + limit);
  const previewMultiple = selected.length > 1;
  return selected.map((row) => {
    const fullText = String(row.text ?? "");
    const queryTruncated = previewMultiple && fullText.length > DEFAULT_HOST_MAIL_HISTORY_PREVIEW_CHARS;
    const item = {
      from: String(row.from),
      text: queryTruncated ? fullText.slice(0, DEFAULT_HOST_MAIL_HISTORY_PREVIEW_CHARS) : fullText,
    };
    if (row.truncated === true || queryTruncated) item.truncated = true;
    return Object.freeze(item);
  });
}
