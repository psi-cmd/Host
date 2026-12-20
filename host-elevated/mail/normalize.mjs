// Input validation and output shaping for the mail capability. Pure helpers:
// nothing here talks to the IMAP server.
import { HostError } from "#host/errors.mjs";

export const MAX_SELECTION = 100_000;

const BOOLEAN_KEYS = new Set(["seen", "flagged", "answered", "draft", "deleted", "all", "new", "old", "recent"]);
const STRING_KEYS = new Set([
  "from", "to", "cc", "bcc", "subject", "body", "text", "keyword", "unKeyword",
  "gmraw", "gmailraw", "emailId", "threadId",
]);
const DATE_KEYS = new Set(["since", "before", "on", "sentSince", "sentBefore", "sentOn"]);
const NUMBER_KEYS = new Set(["larger", "smaller"]);

export function mailError(code, message, extra = {}) {
  return new HostError(code, message, extra);
}

export function mailboxPath(value, name = "mailbox") {
  if (typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value))
    throw new TypeError(`${name} must be a non-empty mailbox path without line breaks.`);
  return value.trim();
}

// A dropped selector or limit can silently widen a bulk write.
export function writeFields(value = {}, name, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.prototype.toString.call(value) !== "[object Object]")
    throw new TypeError(name + " must be an object.");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      throw new TypeError(name + "." + key + " is not supported. Expected " + allowed.join(", ") + ".");
  }
  return value;
}

export function selectionLimit(selection) {
  writeFields(selection, "selection", ["query", "thread", "limit"]);
  if (("query" in selection) === ("thread" in selection))
    throw new TypeError("selection needs exactly one of query or thread.");
  if ("query" in selection && !selection.query)
    throw new TypeError("selection.query must be explicit. Use {} to match all messages.");
  return limitOf(selection.limit, null, MAX_SELECTION);
}

export function limitOf(value, defaultLimit, cap) {
  if (value === undefined) return defaultLimit;
  if (!Number.isInteger(value) || value < 1 || value > cap)
    throw new RangeError(`limit must be an integer between 1 and ${cap}.`);
  return value;
}

function dateOf(value, key) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(value);
  throw new TypeError(`query.${key} must be an ISO date string.`);
}

/**
 * Accepts a string (full-text search) or an object using a whitelisted subset
 * of ImapFlow's SearchObject. Unknown keys are rejected rather than ignored, so
 * a typo cannot silently widen a selection that a later move acts on.
 */
export function searchQuery(query, depth = 0) {
  if (depth > 4) throw new TypeError("query nests too deeply.");
  if (query === undefined || query === null) return { all: true };
  if (typeof query === "string") {
    if (!query.trim()) throw new TypeError("query string must not be empty.");
    return { text: query.trim() };
  }
  if (typeof query !== "object" || Array.isArray(query))
    throw new TypeError("query must be a string or an object.");
  const out = {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (BOOLEAN_KEYS.has(key)) {
      if (typeof value !== "boolean") throw new TypeError(`query.${key} must be a boolean.`);
      out[key] = value;
    } else if (STRING_KEYS.has(key)) {
      if (typeof value !== "string" || !value.trim()) throw new TypeError(`query.${key} must be a non-empty string.`);
      out[key] = value.trim();
    } else if (DATE_KEYS.has(key)) {
      out[key] = dateOf(value, key);
    } else if (NUMBER_KEYS.has(key)) {
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`query.${key} must be a non-negative integer.`);
      out[key] = value;
    } else if (key === "header") {
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new TypeError("query.header must be an object of header name to value.");
      out.header = Object.fromEntries(Object.entries(value).map(([name, text]) => {
        if (typeof text !== "string" && text !== true) throw new TypeError(`query.header.${name} must be a string or true.`);
        return [name, text];
      }));
    } else if (key === "not") {
      out.not = searchQuery(value, depth + 1);
    } else if (key === "or") {
      if (!Array.isArray(value) || value.length < 2) throw new TypeError("query.or must be an array of at least two queries.");
      out.or = value.map((item) => searchQuery(item, depth + 1));
    } else {
      throw new TypeError(`query.${key} is not a supported search key.`);
    }
  }
  return Object.keys(out).length ? out : { all: true };
}

export function uidList(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SELECTION ||
      !value.every((uid) => Number.isSafeInteger(uid) && uid > 0))
    throw new TypeError(`uids must be an array of 1–${MAX_SELECTION} positive UIDs.`);
  return [...new Set(value)].sort((a, b) => a - b);
}

function addresses(list) {
  return Array.isArray(list)
    ? list.map((item) => ({ name: item?.name || null, address: item?.address || null }))
    : [];
}

function isoDate(value) {
  const date = value instanceof Date ? value : value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function summary(message, mailbox) {
  const envelope = message.envelope || {};
  return {
    uid: message.uid,
    mailbox,
    date: isoDate(message.internalDate || envelope.date),
    from: addresses(envelope.from),
    to: addresses(envelope.to),
    subject: envelope.subject ?? "",
    messageId: envelope.messageId || null,
    flags: message.flags ? [...message.flags] : [],
    ...(message.labels ? { labels: [...message.labels] } : {}),
    ...(message.threadId ? { threadId: String(message.threadId) } : {}),
    size: message.size ?? null,
  };
}

// Raw header value, unfolded, from mailparser's headerLines.
function rawHeader(parsed, key) {
  const line = (parsed.headerLines || []).find((item) => item?.key === key)?.line;
  if (typeof line !== "string") return null;
  const value = line.slice(line.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim();
  return value || null;
}

export function parsedMessage(parsed, { uid, mailbox, flags, labels, maxChars }) {
  const text = String(parsed.text || "");
  return {
    uid,
    mailbox,
    date: isoDate(parsed.date),
    from: addresses(parsed.from?.value),
    to: addresses(parsed.to?.value),
    cc: addresses(parsed.cc?.value),
    replyTo: addresses(parsed.replyTo?.value),
    subject: parsed.subject ?? "",
    messageId: parsed.messageId || null,
    flags,
    ...(labels ? { labels } : {}),
    listId: rawHeader(parsed, "list-id"),
    listUnsubscribe: rawHeader(parsed, "list-unsubscribe"),
    text: text.length > maxChars ? text.slice(0, maxChars) : text,
    textTruncated: text.length > maxChars,
    textLength: text.length,
    htmlAvailable: Boolean(parsed.html),
    attachments: (parsed.attachments || []).map((item) => ({
      filename: item.filename || null,
      contentType: item.contentType || null,
      size: item.size ?? null,
    })),
  };
}

// IMAP flags are atoms; Gmail labels may contain spaces.
export function flagList(value, name, { labels = false } = {}) {
  if (value === undefined) return [];
  const invalid = labels ? /[\r\n\0]/ : /[\r\n\0\s()]/;
  if (!Array.isArray(value) || !value.every((flag) => typeof flag === "string" && flag.trim() && !invalid.test(flag.trim())))
    throw new TypeError(`${name} must be an array of ${labels ? "Gmail label" : "IMAP flag"} names.`);
  return [...new Set(value.map((flag) => flag.trim()))];
}

/**
 * Senders of a set of messages, most frequent first:
 * rows of {address, name, seen, date} -> [{address, name, count, unread, newest}].
 */
export function groupSenders(rows, limit) {
  const by = new Map();
  for (const row of rows) {
    const key = String(row.address || "").toLowerCase() || "(none)";
    const entry = by.get(key) ?? { address: key, name: row.name || null, count: 0, unread: 0, newest: null };
    entry.count += 1;
    if (!row.seen) entry.unread += 1;
    if (row.date && (!entry.newest || row.date > entry.newest)) entry.newest = row.date;
    if (!entry.name && row.name) entry.name = row.name;
    by.set(key, entry);
  }
  const all = [...by.values()].sort((a, b) => b.count - a.count || a.address.localeCompare(b.address));
  return { senderCount: all.length, senders: all.slice(0, limit) };
}
