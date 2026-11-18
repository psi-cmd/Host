// IMAP mailbox organizer. Reads never change message state (mailboxes are
// opened read-only, so fetching a body does not mark it \Seen). Every write
// is a dry run unless called with { dryRun:false }, and applied writes are
// appended to an audit log under the capability cache.
import path from "node:path";
import { HostError } from "../../host/errors.mjs";
import { openLog } from "../../host/store.mjs";
import {
  MAX_SELECTION, PREVIEW_ROWS, flagList, limitOf, mailError, mailboxPath,
  parsedMessage, searchQuery, summary, uidList, uidRange,
} from "./normalize.mjs";

const LOG_FILE = "actions.jsonl";
const DEFAULT_SELECTION = 200;
const FORBIDDEN_FLAGS = new Set(["\\deleted"]);

function configFrom(secrets, env) {
  const vars = secrets && typeof secrets === "object" ? secrets : {};
  const pick = (key) => String(vars[key] ?? env[key] ?? "").trim();
  const host = pick("MAIL_IMAP_HOST");
  const user = pick("MAIL_IMAP_USER");
  const pass = pick("MAIL_IMAP_PASS");
  const portText = pick("MAIL_IMAP_PORT");
  const port = portText ? Number(portText) : 993;
  const secureText = pick("MAIL_IMAP_SECURE").toLowerCase();
  const secure = secureText ? !["0", "false", "no"].includes(secureText) : port === 993;
  const valid = Boolean(host && user && pass) && Number.isInteger(port) && port > 0 && port < 65536;
  return { host, user, pass, port, secure, valid };
}

function mapObject(map) {
  return map instanceof Map ? Object.fromEntries([...map].map(([from, to]) => [String(from), to])) : null;
}

export function createMailCapability({
  secrets = {}, cacheDir, makeClient, parse, env = process.env, now = () => new Date(),
} = {}) {
  if (!cacheDir) throw new TypeError("mail capability requires cacheDir.");
  if (typeof makeClient !== "function") throw new TypeError("mail capability requires makeClient.");
  if (typeof parse !== "function") throw new TypeError("mail capability requires parse.");
  const config = configFrom(secrets, env);
  const log = openLog(path.join(cacheDir, LOG_FILE), { rotateBytes: 5 * 1024 * 1024 });
  let client = null;
  let pending = null;

  async function connectedClient() {
    if (!config.valid)
      throw mailError("MAIL_CONFIG_REQUIRED", "Set MAIL_IMAP_HOST, MAIL_IMAP_USER and MAIL_IMAP_PASS (optional MAIL_IMAP_PORT, MAIL_IMAP_SECURE) in secrets.env, then reload.");
    if (client?.usable !== false && client) return client;
    client = null;
    if (!pending) {
      pending = (async () => {
        const candidate = await makeClient({
          host: config.host, port: config.port, secure: config.secure,
          auth: { user: config.user, pass: config.pass },
        });
        const drop = () => { if (client === candidate) client = null; };
        candidate.on?.("close", drop);
        candidate.on?.("error", drop);
        try {
          await candidate.connect();
        } catch (cause) {
          candidate.close?.();
          throw new HostError(
            cause?.authenticationFailed ? "MAIL_AUTH_FAILED" : "MAIL_CONNECT_FAILED",
            cause?.authenticationFailed
              ? "IMAP login was rejected. Check MAIL_IMAP_USER / MAIL_IMAP_PASS (Gmail needs an app password)."
              : `Could not connect to ${config.host}:${config.port}: ${cause?.message || cause}`,
            { cause },
          );
        }
        client = candidate;
        return candidate;
      })().finally(() => { pending = null; });
    }
    return pending;
  }

  const isGmail = (c) => Boolean(c.capabilities?.has?.("X-GM-EXT-1"));

  async function withMailbox(mailbox, { readOnly }, work) {
    const c = await connectedClient();
    let lock;
    try {
      lock = await c.getMailboxLock(mailbox, { readOnly });
    } catch (cause) {
      throw new HostError("MAIL_MAILBOX_OPEN_FAILED", `Could not open mailbox ${JSON.stringify(mailbox)}: ${cause?.message || cause}`, { cause });
    }
    try {
      const uidValidity = c.mailbox?.uidValidity == null ? null : String(c.mailbox.uidValidity);
      return await work(c, uidValidity);
    } finally {
      lock.release();
    }
  }

  async function searchUids(c, query) {
    const found = await c.search(searchQuery(query), { uid: true });
    return (Array.isArray(found) ? found : []).sort((a, b) => b - a);
  }

  async function summaries(c, uids, mailbox) {
    if (!uids.length) return [];
    const gmail = isGmail(c);
    const rows = [];
    const query = { uid: true, envelope: true, flags: true, internalDate: true, size: true, ...(gmail ? { labels: true, threadId: true } : {}) };
    for await (const message of c.fetch(uidRange(uids), query, { uid: true })) rows.push(summary(message, mailbox));
    return rows.sort((a, b) => b.uid - a.uid);
  }

  async function specialUse(c, use) {
    const rows = await c.list();
    return rows.find((row) => row.specialUse === use)?.path || null;
  }

  // Resolve a selection (UID array, or { query, limit }) against the open
  // mailbox, show it (dry run) or hand the existing UIDs to `apply`.
  async function organize(action, selection, opts, { prepare = async () => ({}), apply }) {
    const { mailbox: rawMailbox = "INBOX", dryRun = true, uidValidity: expected } = opts || {};
    if (typeof dryRun !== "boolean") throw new TypeError("dryRun must be a boolean.");
    const mailbox = mailboxPath(rawMailbox);
    const byQuery = selection && typeof selection === "object" && !Array.isArray(selection);
    if (byQuery && !("query" in selection)) throw new TypeError("selection object must have a query property.");
    const requested = byQuery ? null : uidList(selection);
    const max = byQuery ? limitOf(selection.limit, DEFAULT_SELECTION, MAX_SELECTION) : null;
    return withMailbox(mailbox, { readOnly: dryRun }, async (c, uidValidity) => {
      if (requested && !dryRun) {
        if (expected === undefined)
          throw mailError("MAIL_UIDVALIDITY_REQUIRED", "Applying to explicit UIDs requires the uidValidity returned by search() or the dry run.");
        if (String(expected) !== uidValidity)
          throw mailError("MAIL_UIDVALIDITY_CHANGED", `Mailbox ${mailbox} UIDVALIDITY is now ${uidValidity}; search again before applying.`, { details: { expected: String(expected), actual: uidValidity } });
      }
      let uids = requested;
      let remaining = 0;
      if (byQuery) {
        const all = await searchUids(c, selection.query);
        uids = all.slice(0, max);
        remaining = all.length - uids.length;
      }
      const rows = await summaries(c, uids, mailbox);
      const existing = rows.map((row) => row.uid);
      const missing = requested ? requested.filter((uid) => !existing.includes(uid)) : [];
      const extra = await prepare(c, mailbox);
      const base = {
        action, mailbox, ...extra, uidValidity, count: existing.length, uids: existing,
        ...(missing.length ? { missing } : {}), ...(byQuery ? { remaining } : {}),
      };
      if (dryRun) return { dryRun: true, ...base, preview: rows.slice(0, PREVIEW_ROWS) };
      if (!existing.length) return { dryRun: false, ...base };
      const result = await apply(c, existing.slice().sort((a, b) => a - b), extra);
      await log.append({ at: now().toISOString(), ...base, ...result });
      return { dryRun: false, ...base, ...result };
    });
  }

  function transfer(action, method, selection, target, opts) {
    const destination = mailboxPath(target, "target");
    return organize(action, selection, opts, {
      prepare: async (_c, mailbox) => {
        if (destination === mailbox) throw mailError("MAIL_SAME_MAILBOX", `Target ${destination} is the source mailbox.`);
        return { target: destination };
      },
      apply: async (c, uids) => {
        const response = await c[method](uidRange(uids), destination, { uid: true });
        if (!response) throw mailError("MAIL_OPERATION_FAILED", `${action} to ${destination} was rejected by the server.`);
        return {
          uidMap: mapObject(response.uidMap),
          targetUidValidity: response.uidValidity == null ? null : String(response.uidValidity),
        };
      },
    });
  }

  function special(action, use, selection, opts, { gmailUse } = {}) {
    let destination = null;
    return organize(action, selection, opts, {
      prepare: async (c, mailbox) => {
        const wanted = gmailUse && isGmail(c) ? gmailUse : use;
        destination = await specialUse(c, wanted);
        if (!destination)
          throw mailError("MAIL_SPECIAL_MAILBOX_MISSING", `This account has no ${wanted} mailbox; use move(selection, target) instead.`);
        if (destination === mailbox) throw mailError("MAIL_SAME_MAILBOX", `Messages are already in ${destination}.`);
        return { target: destination };
      },
      apply: async (c, uids) => {
        const response = await c.messageMove(uidRange(uids), destination, { uid: true });
        if (!response) throw mailError("MAIL_OPERATION_FAILED", `${action} to ${destination} was rejected by the server.`);
        return { uidMap: mapObject(response.uidMap) };
      },
    });
  }

  function changeFlags(action, selection, { add, remove } = {}, opts, { labels = false } = {}) {
    const adding = flagList(add, "add", { labels });
    const removing = flagList(remove, "remove", { labels });
    if (!adding.length && !removing.length) throw new TypeError(`${action} needs add or remove.`);
    if (!labels && [...adding].some((flag) => FORBIDDEN_FLAGS.has(flag.toLowerCase())))
      throw mailError("MAIL_FLAG_FORBIDDEN", "Setting \\Deleted is not supported; use trash() instead.");
    return organize(action, selection, opts, {
      prepare: async (c) => {
        if (labels && !isGmail(c)) throw mailError("MAIL_LABELS_UNSUPPORTED", "Labels need a Gmail account; use move/copy for folders.");
        return { add: adding, remove: removing };
      },
      apply: async (c, uids) => {
        const range = uidRange(uids);
        const options = { uid: true, ...(labels ? { useLabels: true } : {}) };
        if (adding.length && !(await c.messageFlagsAdd(range, adding, options)))
          throw mailError("MAIL_OPERATION_FAILED", `${action}: adding ${adding.join(", ")} was rejected.`);
        if (removing.length && !(await c.messageFlagsRemove(range, removing, options)))
          throw mailError("MAIL_OPERATION_FAILED", `${action}: removing ${removing.join(", ")} was rejected.`);
        return {};
      },
    });
  }

  return Object.freeze({
    status() {
      return {
        configured: config.valid,
        connected: Boolean(client && client.usable !== false),
        host: config.host || null,
        port: config.port,
        secure: config.secure,
        gmail: client ? isGmail(client) : null,
      };
    },

    async mailboxes({ counts = true } = {}) {
      const c = await connectedClient();
      const rows = await c.list(counts ? { statusQuery: { messages: true, unseen: true } } : {});
      return {
        gmail: isGmail(c),
        mailboxes: rows.map((row) => ({
          path: row.path,
          name: row.name,
          specialUse: row.specialUse || null,
          subscribed: row.subscribed ?? null,
          ...(row.status ? { messages: row.status.messages ?? null, unseen: row.status.unseen ?? null } : {}),
        })),
      };
    },

    search(query, { mailbox = "INBOX", limit, offset = 0 } = {}) {
      const box = mailboxPath(mailbox);
      const size = limitOf(limit, 50, 200);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError("offset must be a non-negative integer.");
      return withMailbox(box, { readOnly: true }, async (c, uidValidity) => {
        const all = await searchUids(c, query);
        const messages = await summaries(c, all.slice(offset, offset + size), box);
        return { mailbox: box, uidValidity, total: all.length, offset, count: messages.length, messages };
      });
    },

    get(uid, { mailbox = "INBOX", maxChars = 20000 } = {}) {
      if (!Number.isSafeInteger(uid) || uid < 1) throw new TypeError("uid must be a positive integer.");
      if (!Number.isSafeInteger(maxChars) || maxChars < 0 || maxChars > 500000)
        throw new RangeError("maxChars must be an integer between 0 and 500000.");
      const box = mailboxPath(mailbox);
      return withMailbox(box, { readOnly: true }, async (c, uidValidity) => {
        const gmail = isGmail(c);
        const message = await c.fetchOne(String(uid), { uid: true, source: true, flags: true, ...(gmail ? { labels: true } : {}) }, { uid: true });
        if (!message?.source) throw mailError("MAIL_MESSAGE_NOT_FOUND", `UID ${uid} is not in ${box}.`);
        const parsed = await parse(message.source);
        return {
          uidValidity,
          ...parsedMessage(parsed, {
            uid, mailbox: box, maxChars,
            flags: message.flags ? [...message.flags] : [],
            labels: message.labels ? [...message.labels] : null,
          }),
        };
      });
    },

    move: (selection, target, opts) => transfer("move", "messageMove", selection, target, opts),
    copy: (selection, target, opts) => transfer("copy", "messageCopy", selection, target, opts),
    archive: (selection, opts) => special("archive", "\\Archive", selection, opts, { gmailUse: "\\All" }),
    trash: (selection, opts) => special("trash", "\\Trash", selection, opts),
    junk: (selection, opts) => special("junk", "\\Junk", selection, opts),
    setFlags: (selection, change, opts) => changeFlags("setFlags", selection, change, opts),
    markRead: (selection, opts) => changeFlags("markRead", selection, { add: ["\\Seen"] }, opts),
    markUnread: (selection, opts) => changeFlags("markUnread", selection, { remove: ["\\Seen"] }, opts),
    star: (selection, opts) => changeFlags("star", selection, { add: ["\\Flagged"] }, opts),
    unstar: (selection, opts) => changeFlags("unstar", selection, { remove: ["\\Flagged"] }, opts),
    label: (selection, change, opts) => changeFlags("label", selection, change, opts, { labels: true }),

    async createMailbox(target, { dryRun = true } = {}) {
      const box = mailboxPath(target, "path");
      const c = await connectedClient();
      const exists = (await c.list()).some((row) => row.path === box);
      if (dryRun || exists) return { dryRun, action: "createMailbox", path: box, exists, created: false };
      const response = await c.mailboxCreate(box);
      const result = { action: "createMailbox", path: response?.path || box, created: Boolean(response?.created ?? true) };
      await log.append({ at: now().toISOString(), ...result });
      return { dryRun: false, exists: false, ...result };
    },

    async actions({ limit } = {}) {
      const size = limitOf(limit, 20, 200);
      const entries = [];
      for await (const entry of log.readBackward()) {
        entries.push(entry);
        if (entries.length >= size) break;
      }
      return { count: entries.length, actions: entries };
    },

    async disconnect() {
      if (pending) await pending.catch(() => {});
      const current = client;
      client = null;
      if (current) await current.logout().catch(() => current.close?.());
      return { disconnected: true };
    },
  });
}
