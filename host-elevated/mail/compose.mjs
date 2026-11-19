// Outgoing mail: validation of a message to send, and the reply / forward
// shapes both backends share. Pure helpers apart from reading attachment
// files named by `path`.
import fs from "node:fs";
import { mailError } from "./normalize.mjs";

export const MAX_RECIPIENTS = 100;
const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+$/;
const NAMED = /^\s*"?([^"<]*?)"?\s*<([^<>\s]+)>\s*$/;

function oneAddress(value, name) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const address = String(value.address ?? "").trim();
    const display = value.name == null ? null : String(value.name).trim() || null;
    if (!ADDRESS.test(address) || /[\r\n]/.test(display || "")) throw new TypeError(`${name} has an invalid address: ${JSON.stringify(value)}.`);
    return { name: display, address };
  }
  if (typeof value !== "string" || /[\r\n\0]/.test(value)) throw new TypeError(`${name} entries must be addresses.`);
  const named = NAMED.exec(value);
  const address = (named ? named[2] : value).trim();
  if (!ADDRESS.test(address)) throw new TypeError(`${name} has an invalid address: ${JSON.stringify(value)}.`);
  return { name: named?.[1].trim() || null, address };
}

/** "a@x, B <b@y>", ["a@x"], or [{name, address}] -> [{name, address}]. */
export function addressList(value, name) {
  if (value === undefined || value === null || value === "") return [];
  const items = typeof value === "string" ? value.split(/[,;](?=(?:[^"]*"[^"]*")*[^"]*$)/).map((s) => s.trim()).filter(Boolean)
    : Array.isArray(value) ? value : [value];
  return items.map((item) => oneAddress(item, name));
}

function attachmentOf(item, i) {
  if (!item || typeof item !== "object") throw new TypeError(`attachments[${i}] must be an object.`);
  let content;
  if (item.path !== undefined) {
    if (typeof item.path !== "string" || !item.path) throw new TypeError(`attachments[${i}].path must be a file path.`);
    try {
      content = fs.readFileSync(item.path);
    } catch (cause) {
      throw mailError("MAIL_ATTACHMENT_UNREADABLE", `Cannot read attachment ${item.path}: ${cause.message}`, { cause });
    }
  } else if (Buffer.isBuffer(item.content)) {
    content = item.content;
  } else if (typeof item.content === "string") {
    const encoding = item.encoding ?? "utf8";
    if (encoding !== "utf8" && encoding !== "base64") throw new TypeError(`attachments[${i}].encoding must be "utf8" or "base64".`);
    content = Buffer.from(item.content, encoding);
  } else {
    throw new TypeError(`attachments[${i}] needs content (string) or path.`);
  }
  const filename = item.filename ?? (item.path ? item.path.split(/[\\/]/).pop() : null);
  if (typeof filename !== "string" || !filename.trim() || /[\r\n\0]/.test(filename))
    throw new TypeError(`attachments[${i}].filename must be a file name.`);
  return { filename: filename.trim(), contentType: typeof item.contentType === "string" && item.contentType ? item.contentType : null, content };
}

export function attachmentList(value, maxBytes) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError("attachments must be an array.");
  const list = value.map(attachmentOf);
  const total = list.reduce((sum, item) => sum + item.content.length, 0);
  if (total > maxBytes)
    throw mailError("MAIL_ATTACHMENT_TOO_LARGE", `Attachments total ${total} bytes; this account accepts at most ${maxBytes}.`);
  return list;
}

function textOf(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new TypeError(`${name} must be a string.`);
  return value;
}

function countRecipients(message) {
  const count = message.to.length + message.cc.length + message.bcc.length;
  if (count > MAX_RECIPIENTS) throw new RangeError(`At most ${MAX_RECIPIENTS} recipients per message.`);
  return count;
}

/**
 * A new message: `{to, cc?, bcc?, replyTo?, subject, text?, html?, attachments?}`.
 * A draft may leave out recipients and subject.
 */
export function outgoingMessage(input, { draft = false, maxAttachmentBytes }) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("message must be an object.");
  const known = new Set(["to", "cc", "bcc", "replyTo", "subject", "text", "html", "attachments"]);
  for (const key of Object.keys(input)) if (!known.has(key)) throw new TypeError(`message.${key} is not supported.`);
  const message = {
    to: addressList(input.to, "to"),
    cc: addressList(input.cc, "cc"),
    bcc: addressList(input.bcc, "bcc"),
    replyTo: addressList(input.replyTo, "replyTo"),
    subject: textOf(input.subject, "subject") ?? "",
    text: textOf(input.text, "text"),
    html: textOf(input.html, "html"),
    attachments: attachmentList(input.attachments, maxAttachmentBytes),
  };
  if (/[\r\n]/.test(message.subject)) throw new TypeError("subject must be one line.");
  if (!countRecipients(message) && !draft) throw new TypeError("message needs at least one of to, cc or bcc.");
  if (!draft && !message.subject.trim()) throw new TypeError("message needs a subject.");
  if (message.text === null && message.html === null && !draft) throw new TypeError("message needs text or html.");
  return message;
}

/** Reply or forward input: `{text?, to?, cc?, bcc?, attachments?}` (+ `all` for replies). */
export function responseInput(input, kind, { maxAttachmentBytes }) {
  const value = input ?? {};
  if (typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${kind} must be an object.`);
  const known = new Set(["text", "html", "to", "cc", "bcc", "attachments", ...(kind === "reply" ? ["all"] : [])]);
  for (const key of Object.keys(value)) if (!known.has(key)) throw new TypeError(`${kind}.${key} is not supported.`);
  if (value.all !== undefined && typeof value.all !== "boolean") throw new TypeError("reply.all must be a boolean.");
  const out = {
    text: textOf(value.text, `${kind}.text`) ?? "",
    html: textOf(value.html, `${kind}.html`),
    all: Boolean(value.all),
    to: addressList(value.to, "to"),
    cc: addressList(value.cc, "cc"),
    bcc: addressList(value.bcc, "bcc"),
    attachments: attachmentList(value.attachments, maxAttachmentBytes),
  };
  countRecipients(out);
  return out;
}

const lower = (entry) => entry.address.toLowerCase();

function dedupe(list, exclude = new Set()) {
  const seen = new Set(exclude);
  return list.filter((entry) => {
    const key = lower(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const escapeHtml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Plain text as an HTML fragment, line breaks kept. */
export const textHtml = (text) => escapeHtml(text).replace(/\r?\n/g, "<br>");
// The HTML body of a reply or forward: the note, then the original below a header.
function htmlResponse(note, header, original, { quote }) {
  const body = original.html ?? `<div>${textHtml(original.text || "")}</div>`;
  const wrapped = quote ? `<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${body}</blockquote>` : body;
  return `<div>${note}</div><br><div>${header}</div>${wrapped}`;
}

const prefixed = (prefix, subject) => (new RegExp(`^${prefix}:`, "i").test(subject.trim()) ? subject : `${prefix}: ${subject}`);
const display = (list) => list.map((e) => (e.name ? `${e.name} <${e.address}>` : e.address)).join(", ");

/**
 * Recipients, subject, threading headers and quoted text of a reply, from an
 * original `{from, to, cc, replyTo, subject, date, messageId, references, text}`.
 */
export function replyMessage(original, response, { self }) {
  const me = new Set([String(self || "").toLowerCase()]);
  const primary = original.replyTo?.length ? original.replyTo : original.from || [];
  let to = dedupe([...primary, ...response.to], me);
  // Replying to one's own message goes to its recipients, as mail clients do.
  if (!to.length) to = dedupe(original.to || [], me);
  const cc = dedupe([...(response.all ? [...(original.to || []), ...(original.cc || [])] : []), ...response.cc], new Set([...me, ...to.map(lower)]));
  const quoted = String(original.text || "").replace(/\r\n/g, "\n").split("\n").map((line) => `> ${line}`).join("\n");
  const references = [...(Array.isArray(original.references) ? original.references : original.references ? String(original.references).split(/\s+/) : []), original.messageId].filter(Boolean);
  const said = `On ${original.date || "an earlier date"}, ${display(original.from || []) || "the sender"} wrote:`;
  return {
    to, cc, bcc: response.bcc, replyTo: [],
    subject: prefixed("Re", original.subject || ""),
    text: `${response.text}\n\n${said}\n${quoted}\n`,
    html: response.html === null ? null : htmlResponse(response.html, textHtml(said), original, { quote: true }),
    attachments: response.attachments,
    inReplyTo: original.messageId || null,
    references: [...new Set(references)],
  };
}

/** An inline forward (the original's text below the note, its attachments kept). */
export function forwardMessage(original, response) {
  if (!response.to.length && !response.cc.length && !response.bcc.length)
    throw new TypeError("forward needs at least one of to, cc or bcc.");
  const header = [
    "---------- Forwarded message ---------",
    `From: ${display(original.from || [])}`,
    `Date: ${original.date || ""}`,
    `Subject: ${original.subject || ""}`,
    `To: ${display(original.to || [])}`,
    ...(original.cc?.length ? [`Cc: ${display(original.cc)}`] : []),
  ].join("\n");
  return {
    to: response.to, cc: response.cc, bcc: response.bcc, replyTo: [],
    subject: prefixed("Fwd", original.subject || ""),
    text: `${response.text}${response.text ? "\n\n" : ""}${header}\n\n${original.text || ""}`,
    html: response.html === null ? null : htmlResponse(response.html, textHtml(header), original, { quote: false }),
    attachments: [...(original.attachments || []), ...response.attachments],
    inReplyTo: null,
    references: [],
  };
}

/** The recipient summary every send result reports. */
export function sentSummary(message) {
  const list = (entries) => entries.map((e) => e.address);
  return { to: list(message.to), cc: list(message.cc), bcc: list(message.bcc), subject: message.subject, attachments: message.attachments.map((a) => a.filename) };
}
