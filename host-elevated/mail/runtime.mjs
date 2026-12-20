// IMAP mailbox organizer and SMTP sender. Reads never change message state
// (mailboxes are opened read-only, so fetching a body does not mark it \Seen).
// Writes are resumable operations (operations.mjs): a selection is fixed
// first, then worked through in chunks; undo(op) reverses what changed.
import { HostError } from "#host/errors.mjs";
import {
  forwardMessage, outgoingMessage, replyMessage, responseInput, sentSummary,
} from "./compose.mjs";
import {
  MAX_SELECTION, selectionLimit, writeFields, flagList, limitOf, mailError, mailboxPath,
  groupSenders, parsedMessage, searchQuery, summary, uidList,
} from "./normalize.mjs";
import { continuationBudget, createOperations, invertEffective, parseUidSet, reportOf, secondsOf, uidSet, withBudget, writeBudget } from "./operations.mjs";

// Gmail accepts 25 MB messages; base64 grows attachments by a third.
const MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024;
const FORBIDDEN_FLAGS = new Set(["\\deleted"]);
const MOVE_CHUNK = 250;
const FLAG_CHUNK = 1000;

/**
 * The password account from secrets.env (MAIL_IMAP_*), as a connection:
 * `{account, provider, host, port, secure, user, smtp, credentials(), invalidate?()}`.
 */
export function passwordConnection(secrets = {}, env = process.env) {
  const vars = secrets && typeof secrets === "object" ? secrets : {};
  const pick = (key) => String(vars[key] ?? env[key] ?? "").trim();
  const host = pick("MAIL_IMAP_HOST");
  const user = pick("MAIL_IMAP_USER");
  const pass = pick("MAIL_IMAP_PASS");
  const portText = pick("MAIL_IMAP_PORT");
  const port = portText ? Number(portText) : 993;
  const secureText = pick("MAIL_IMAP_SECURE").toLowerCase();
  const secure = secureText ? !["0", "false", "no"].includes(secureText) : port === 993;
  if (!(host && user && pass) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const smtpHost = pick("MAIL_SMTP_HOST");
  const smtpPortText = pick("MAIL_SMTP_PORT");
  const smtpPort = smtpPortText ? Number(smtpPortText) : 465;
  const smtpSecureText = pick("MAIL_SMTP_SECURE").toLowerCase();
  const smtp = smtpHost && Number.isInteger(smtpPort) && smtpPort > 0 && smtpPort < 65536
    ? {
      host: smtpHost, port: smtpPort,
      secure: smtpSecureText ? !["0", "false", "no"].includes(smtpSecureText) : smtpPort === 465,
      user: pick("MAIL_SMTP_USER") || user, pass: pick("MAIL_SMTP_PASS") || pass,
    }
    : null;
  return { account: "imap", provider: "password", host, port, secure, user, smtp, credentials: async () => ({ pass }) };
}

const sendAddress = (entry) => (entry.name ? { name: entry.name, address: entry.address } : entry.address);

// The fields replies, forwards and drafts need from a parsed message.
function parsedOriginal(parsed) {
  const list = (field) => (parsed[field]?.value || []).map((e) => ({ name: e.name || null, address: e.address })).filter((e) => e.address);
  return {
    from: list("from"), to: list("to"), cc: list("cc"), bcc: list("bcc"), replyTo: list("replyTo"),
    subject: parsed.subject ?? "",
    date: parsed.date instanceof Date && Number.isFinite(parsed.date.getTime()) ? parsed.date.toUTCString() : null,
    messageId: parsed.messageId || null,
    inReplyTo: parsed.inReplyTo || null,
    references: Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : [],
    text: String(parsed.text || ""),
    html: typeof parsed.html === "string" ? parsed.html : null,
    attachments: (parsed.attachments || []).map((a) => ({ filename: a.filename || "attachment", contentType: a.contentType || null, content: a.content })),
  };
}

// A saved draft as a message to send or rewrite.
function draftMessage(source) {
  return {
    to: source.to, cc: source.cc, bcc: source.bcc, replyTo: source.replyTo,
    subject: source.subject, text: source.text || null, html: source.html,
    attachments: source.attachments, inReplyTo: source.inReplyTo, references: source.references,
  };
}

const has = (set, flag) => [...(set || [])].some((f) => String(f).toLowerCase() === flag.toLowerCase());

// The (sign, flag) pairs a flag operation applies, from add/remove or undo groups.
function flagPairs(record) {
  if (record.groups) return Object.keys(record.groups).map((key) => [key[0], key.slice(1)]);
  return [...(record.add || []).map((f) => ["+", f]), ...(record.remove || []).map((f) => ["-", f])];
}

export function createMailCapability({
  secrets = {}, makeClient, parse, makeTransport, compose, env = process.env, connection, accountNames = [],
  cacheDir = null, now, budgetMs, background = null,
} = {}) {
  if (typeof makeClient !== "function") throw new TypeError("mail capability requires makeClient.");
  if (typeof parse !== "function") throw new TypeError("mail capability requires parse.");
  const config = connection === undefined ? passwordConnection(secrets, env) : connection;
  const ops = createOperations({ cacheDir, account: config?.account ?? null, ...(now ? { now } : {}), ...(budgetMs ? { budgetMs } : {}) });
  let client = null;
  let pending = null;

  async function connectedClient() {
    if (!config)
      throw mailError("MAIL_CONFIG_REQUIRED", "No mail account: sign one in with npm run mail:login -- <gmail|outlook> <name>, or set MAIL_IMAP_HOST, MAIL_IMAP_USER and MAIL_IMAP_PASS in secrets.env, then reload.");
    if (client?.usable !== false && client) return client;
    client = null;
    if (!pending) {
      pending = (async () => {
        const candidate = await makeClient({
          host: config.host, port: config.port, secure: config.secure,
          auth: { user: config.user, ...(await config.credentials()) },
        });
        const drop = () => { if (client === candidate) client = null; };
        candidate.on?.("close", drop);
        candidate.on?.("error", drop);
        try {
          await candidate.connect();
        } catch (cause) {
          candidate.close?.();
          if (cause?.authenticationFailed) config.invalidate?.();
          throw new HostError(
            cause?.authenticationFailed ? "MAIL_AUTH_FAILED" : "MAIL_CONNECT_FAILED",
            cause?.authenticationFailed
              ? (config.provider === "password"
                ? "IMAP login was rejected. Check MAIL_IMAP_USER / MAIL_IMAP_PASS (Gmail needs an app password)."
                : `IMAP rejected the OAuth token for account ${config.account}; run the login CLI for it again.`)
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
    if (query.threadId && !isGmail(c)) throw mailError("MAIL_THREADS_UNSUPPORTED", "Thread selections need a Gmail account.");
    const found = await c.search(searchQuery(query), { uid: true });
    return (Array.isArray(found) ? found : []).sort((a, b) => b - a);
  }

  async function summaries(c, uids, mailbox) {
    if (!uids.length) return [];
    const gmail = isGmail(c);
    const rows = [];
    const query = { uid: true, envelope: true, flags: true, internalDate: true, size: true, ...(gmail ? { labels: true, threadId: true } : {}) };
    for await (const message of c.fetch(uidSet(uids), query, { uid: true })) rows.push(summary(message, mailbox));
    return rows.sort((a, b) => b.uid - a.uid);
  }

  async function specialUse(c, use) {
    const rows = await c.list();
    return rows.find((row) => row.specialUse === use)?.path || null;
  }

  // ----- resumable writes -------------------------------------------------

  function checkValidity(record, uidValidity) {
    if (record.uidValidity != null && uidValidity !== record.uidValidity)
      throw mailError("MAIL_UIDVALIDITY_CHANGED", `Mailbox ${record.mailbox} UIDVALIDITY is now ${uidValidity}; its UIDs were reset, search again.`, {
        details: { op: record.id, expected: record.uidValidity, actual: uidValidity },
      });
  }

  function stepFor(record) {
    if (record.kind === "move" || record.kind === "copy") {
      const method = record.kind === "move" ? "messageMove" : "messageCopy";
      return (chunk) => withMailbox(record.mailbox, { readOnly: false }, async (c, uidValidity) => {
        checkValidity(record, uidValidity);
        const existing = [];
        for await (const m of c.fetch(uidSet(chunk), { uid: true }, { uid: true })) existing.push(m.uid);
        const missing = chunk.filter((uid) => !existing.includes(uid));
        if (!existing.length) return { done: [], missing };
        const response = await c[method](uidSet(existing), record.target, { uid: true });
        if (!response && record.kind === "move") {
          // Gmail can answer a bulk MOVE with an error after moving the
          // messages (seen moving 32 from a label to Trash): count what left.
          const left = [];
          for await (const m of c.fetch(uidSet(existing), { uid: true }, { uid: true })) left.push(m.uid);
          const moved = existing.filter((uid) => !left.includes(uid));
          if (moved.length) return { done: moved, missing, map: {}, failed: left.map((uid) => ({ id: uid, status: null, code: "MAIL_MOVE_REJECTED" })) };
        }
        if (!response) throw mailError("MAIL_OPERATION_FAILED", `${record.action} to ${record.target} was rejected by the server.`);
        if (response.uidValidity != null) record.targetUidValidity = String(response.uidValidity);
        const map = response.uidMap instanceof Map ? Object.fromEntries([...response.uidMap].map(([a, b]) => [String(a), b])) : {};
        return { done: existing, missing, map };
      });
    }
    const pairs = flagPairs(record);
    const groups = record.groups ? Object.fromEntries(Object.entries(record.groups).map(([k, ids]) => [k, new Set(ids)])) : null;
    return (chunk) => withMailbox(record.mailbox, { readOnly: false }, async (c, uidValidity) => {
      checkValidity(record, uidValidity);
      const prior = new Map();
      for await (const m of c.fetch(uidSet(chunk), { uid: true, flags: true, ...(record.labels ? { labels: true } : {}) }, { uid: true }))
        prior.set(m.uid, record.labels ? m.labels : m.flags);
      const effective = {};
      for (const [sign, flag] of pairs) {
        const key = sign + flag;
        const ids = chunk.filter((uid) => prior.has(uid) && (!groups || groups[key].has(uid)) && (sign === "+" ? !has(prior.get(uid), flag) : has(prior.get(uid), flag)));
        if (!ids.length) continue;
        const options = { uid: true, ...(record.labels ? { useLabels: true } : {}) };
        const ok = await (sign === "+" ? c.messageFlagsAdd(uidSet(ids), [flag], options) : c.messageFlagsRemove(uidSet(ids), [flag], options));
        if (!ok) throw mailError("MAIL_OPERATION_FAILED", `${record.action}: ${sign === "+" ? "adding" : "removing"} ${flag} was rejected.`);
        effective[key] = ids;
      }
      return { done: chunk.filter((uid) => prior.has(uid)), missing: chunk.filter((uid) => !prior.has(uid)), effective };
    });
  }

  function report(record) {
    const move = record.kind !== "flags";
    return reportOf(record, (r) => ({
      uidValidity: r.uidValidity,
      uids: uidSet(r.done),
      ...(move ? { targetUids: uidSet(Object.values(r.map)), targetUidValidity: r.targetUidValidity ?? null } : {}),
      ...(!move ? { changed: Object.fromEntries(Object.entries(r.effective).map(([k, ids]) => [k, ids.length])) } : {}),
      ...(r.missing.length ? { missing: uidSet(r.missing) } : {}),
      ...(r.undoOf ? { undoOf: r.undoOf } : {}),
      ...(r.createdLabels ? { createdLabels: r.createdLabels } : {}),
      ...(r.deletedLabels?.length ? { deletedLabels: r.deletedLabels } : {}),
    }));
  }

  async function execute(record, ms) {
    await withBudget(background, ms, (execution) => ops.run(record, { execution, step: stepFor(record), chunkSize: record.kind === "flags" ? FLAG_CHUNK : MOVE_CHUNK, budgetMs: ms ?? undefined }));
    if (record.cleanupLabels && !record.collecting && !record.pending.length && !record.deletedLabels) {
      record.deletedLabels = [];
      for (const label of record.cleanupLabels) if ((await removeEmptyMailbox(label)).deleted) record.deletedLabels.push(label);
      ops.save(record);
    }
    return report(record);
  }

  // A selection: UIDs (array or "1:3,7"), {query, limit?}, or {thread, limit?}.
  function selectionOf(selection) {
    if (Array.isArray(selection)) return { uids: uidList(selection) };
    if (typeof selection === "string") return { uids: parseUidSet(selection, MAX_SELECTION) };
    if (selection && typeof selection === "object") {
      const limit = selectionLimit(selection);
      if ("thread" in selection) {
        if (typeof selection.thread !== "string" || !/^\d+$/.test(selection.thread)) throw new TypeError("selection.thread must be a threadId from search().");
        return { query: { threadId: selection.thread }, limit };
      }
      return { query: selection.query, limit };
    }
    throw new TypeError("selection must be UIDs, a UID set string, {query, limit?} or {thread, limit?}.");
  }

  async function organize(action, selection, opts, fields) {
    const ms = writeBudget(action, opts);
    const { mailbox: rawMailbox = "INBOX", uidValidity: expected } = opts || {};
    const mailbox = mailboxPath(rawMailbox);
    const chosen = selectionOf(selection);
    if (chosen.query) searchQuery(chosen.query);
    return withMailbox(mailbox, { readOnly: true }, async (c, uidValidity) => {
      if (expected !== undefined && String(expected) !== uidValidity)
        throw mailError("MAIL_UIDVALIDITY_CHANGED", `Mailbox ${mailbox} UIDVALIDITY is now ${uidValidity}; search again.`, { details: { expected: String(expected), actual: uidValidity } });
      let target = fields.target ?? null;
      if (fields.special) {
        const wanted = fields.gmailUse && isGmail(c) ? fields.gmailUse : fields.special;
        target = await specialUse(c, wanted);
        if (!target) throw mailError("MAIL_SPECIAL_MAILBOX_MISSING", `This account has no ${wanted} mailbox; use move(selection, target) instead.`);
      }
      if (target === mailbox) throw mailError("MAIL_SAME_MAILBOX", fields.special ? `Messages are already in ${target}.` : `Target ${target} is the source mailbox.`);
      if (fields.labels && !isGmail(c)) throw mailError("MAIL_LABELS_UNSUPPORTED", "Labels need a Gmail account; use move/copy for folders.");
      // Adding a Gmail label that does not exist creates it; undo removes it again.
      let createdLabels = [];
      if (fields.labels && fields.add?.length) {
        const existing = new Set((await c.list()).map((row) => row.path.toLowerCase()));
        createdLabels = fields.add.filter((label) => !label.startsWith("\\") && !existing.has(label.toLowerCase()));
      }
      let uids = chosen.uids;
      let notSelected = 0;
      if (chosen.query) {
        const all = await searchUids(c, chosen.query);
        uids = chosen.limit ? all.slice(0, chosen.limit) : all;
        notSelected = all.length - uids.length;
      }
      return { mailbox, uidValidity, target, uids, notSelected, createdLabels };
    }).then(({ mailbox: box, uidValidity, target, uids, notSelected, createdLabels }) => execute(ops.create({
      action, kind: fields.kind, mailbox: box, target, uidValidity, notSelected,
      ...(fields.add ? { add: fields.add, remove: fields.remove } : {}), ...(fields.labels ? { labels: true } : {}),
      ...(createdLabels.length ? { createdLabels } : {}),
      pending: [...uids].sort((a, b) => a - b),
    }), ms));
  }

  function changeFlags(action, selection, change, opts, { labels = false } = {}) {
    const { add, remove } = writeFields(change, action, ["add", "remove"]);
    const adding = flagList(add, "add", { labels });
    const removing = flagList(remove, "remove", { labels });
    if (!adding.length && !removing.length) throw new TypeError(`${action} needs add or remove.`);
    if (!labels && [...adding].some((flag) => FORBIDDEN_FLAGS.has(flag.toLowerCase())))
      throw mailError("MAIL_FLAG_FORBIDDEN", "Setting \\Deleted is not supported; use trash() instead.");
    return organize(action, selection, opts, { kind: "flags", add: adding, remove: removing, labels });
  }

  async function undo(op, opts) {
    const ms = continuationBudget("undo", opts);
    const record = ops.load(op);
    if (record.collecting || record.pending.length) {
      record.collecting = null;
      record.pending = [];
      record.cancelled = true;
      ops.save(record);
    }
    if (record.kind === "copy") throw mailError("MAIL_UNDO_UNSUPPORTED", "A copy is not undone automatically; trash the copies (targetUids in the target) if they are not wanted.");
    if (record.kind === "move") {
      const targets = Object.values(record.map);
      if (record.done.length && !targets.length)
        throw mailError("MAIL_UNDO_UNSUPPORTED", `The server did not report where ${record.action} put the messages; move them back by searching ${record.target}.`);
      return execute(ops.create({
        action: "undo", undoOf: record.id, kind: "move", mailbox: record.target, target: record.mailbox,
        uidValidity: record.targetUidValidity ?? null, pending: [...targets].sort((a, b) => a - b),
      }), ms);
    }
    const groups = invertEffective(record.effective);
    return execute(ops.create({
      action: "undo", undoOf: record.id, kind: "flags", mailbox: record.mailbox, uidValidity: record.uidValidity,
      ...(record.labels ? { labels: true } : {}), groups,
      ...(record.createdLabels ? { cleanupLabels: record.createdLabels } : {}),
      pending: [...new Set(Object.values(groups).flat())].sort((a, b) => a - b),
    }), ms);
  }

  // Deletes a folder or Gmail label only while it holds no messages.
  async function removeEmptyMailbox(box) {
    const c = await connectedClient();
    const row = (await c.list({ statusQuery: { messages: true } })).find((r) => r.path === box);
    if (!row) return { deleted: false, reason: "missing" };
    if (row.specialUse) throw mailError("MAIL_MAILBOX_PROTECTED", `${box} is the account's ${row.specialUse} mailbox.`);
    if ((row.status?.messages ?? 1) > 0) return { deleted: false, reason: "not empty", messages: row.status?.messages ?? null };
    await c.mailboxDelete(box);
    return { deleted: true };
  }

  // ----- sending ----------------------------------------------------------

  async function original(uid, mailbox) {
    if (!Number.isSafeInteger(uid) || uid < 1) throw new TypeError("uid must be a positive integer.");
    const box = mailboxPath(mailbox);
    return withMailbox(box, { readOnly: true }, async (c) => {
      const message = await c.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (!message?.source) throw mailError("MAIL_MESSAGE_NOT_FOUND", `UID ${uid} is not in ${box}.`);
      return { box, source: parsedOriginal(await parse(message.source)) };
    });
  }

  function mailOptions(message) {
    return {
      from: config.user,
      to: message.to.map(sendAddress),
      cc: message.cc.map(sendAddress),
      bcc: message.bcc.map(sendAddress),
      ...(message.replyTo?.length ? { replyTo: message.replyTo.map(sendAddress) } : {}),
      subject: message.subject,
      ...(message.text != null ? { text: message.text } : {}),
      ...(message.html != null ? { html: message.html } : {}),
      attachments: message.attachments.map((a) => ({ filename: a.filename, content: a.content, ...(a.contentType ? { contentType: a.contentType } : {}) })),
      ...(message.inReplyTo ? { inReplyTo: message.inReplyTo } : {}),
      ...(message.references?.length ? { references: message.references } : {}),
    };
  }

  async function appendTo(use, raw, flags) {
    const c = await connectedClient();
    const box = await specialUse(c, use);
    if (!box) return null;
    const response = await c.append(box, raw, flags);
    return { mailbox: box, uid: response?.uid ?? null, uidValidity: response?.uidValidity == null ? null : String(response.uidValidity) };
  }

  // Sends one composed message over SMTP, or saves it to Drafts (IMAP APPEND).
  async function deliver(action, message, { draft = false } = {}) {
    if (!config) throw mailError("MAIL_CONFIG_REQUIRED", "No mail account is set up.");
    if (typeof compose !== "function" || typeof makeTransport !== "function")
      throw new TypeError("sending requires compose and makeTransport.");
    const total = message.attachments.reduce((sum, a) => sum + a.content.length, 0);
    if (total > MAX_ATTACHMENT_BYTES)
      throw mailError("MAIL_ATTACHMENT_TOO_LARGE", `Attachments total ${total} bytes; this account accepts at most ${MAX_ATTACHMENT_BYTES}.`);
    const summary = sentSummary(message);
    if (draft) {
      const { raw, messageId } = await compose(mailOptions(message), { keepBcc: true });
      const saved = await appendTo("\\Drafts", raw, ["\\Draft", "\\Seen"]);
      if (!saved) throw mailError("MAIL_SPECIAL_MAILBOX_MISSING", "This account has no \\Drafts mailbox.");
      return { action, draft: true, messageId, ...saved, ...summary };
    }
    if (!message.to.length && !message.cc.length && !message.bcc.length) throw new TypeError(`${action} has no recipients.`);
    if (!config.smtp)
      throw mailError("MAIL_SEND_UNCONFIGURED", "This account has no SMTP server; set MAIL_SMTP_HOST (optional MAIL_SMTP_PORT, MAIL_SMTP_USER, MAIL_SMTP_PASS) in secrets.env.");
    const { raw, messageId, envelope } = await compose(mailOptions(message), { keepBcc: false });
    const credentials = await config.credentials();
    const auth = credentials.accessToken
      ? { type: "OAuth2", user: config.user, accessToken: credentials.accessToken }
      : { user: config.smtp.user || config.user, pass: config.smtp.pass || credentials.pass };
    const transport = await makeTransport({ host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure, auth });
    let info;
    try {
      info = await transport.sendMail({ envelope, raw });
    } catch (cause) {
      if (cause?.code === "EAUTH") {
        config.invalidate?.();
        throw new HostError("MAIL_AUTH_FAILED", `SMTP rejected the sign-in for account ${config.account}: ${cause.response || cause.message}`, { cause });
      }
      throw new HostError("MAIL_SEND_FAILED", `Sending failed: ${cause?.response || cause?.message || cause}`, { cause, details: { rejected: cause?.rejected || null } });
    } finally {
      transport.close?.();
    }
    const result = {
      action, sent: true, messageId, ...summary,
      accepted: (info?.accepted || []).map(String), rejected: (info?.rejected || []).map(String),
    };
    // Gmail files sent mail itself; other servers need the copy appended.
    if (config.provider !== "gmail") {
      try {
        if (!isGmail(await connectedClient())) {
          const saved = await appendTo("\\Sent", raw, ["\\Seen"]);
          if (saved) result.savedTo = saved.mailbox;
        }
      } catch (error) {
        result.savedError = error?.message || String(error);
      }
    }
    return result;
  }

  async function markAnswered(uid, box) {
    try {
      await withMailbox(box, { readOnly: false }, (c) => c.messageFlagsAdd(String(uid), ["\\Answered"], { uid: true }));
      return true;
    } catch {
      return false;
    }
  }

  async function draftsMailbox(mailbox) {
    if (mailbox !== undefined) return mailboxPath(mailbox);
    const box = await specialUse(await connectedClient(), "\\Drafts");
    if (!box) throw mailError("MAIL_SPECIAL_MAILBOX_MISSING", "This account has no \\Drafts mailbox.");
    return box;
  }

  // Moves a replaced or sent draft to Trash; false when there is no Trash.
  async function retireDraft(uid, box) {
    return withMailbox(box, { readOnly: false }, async (c) => {
      const trash = await specialUse(c, "\\Trash");
      if (!trash || trash === box) return false;
      return Boolean(await c.messageMove(String(uid), trash, { uid: true }));
    });
  }

  return Object.freeze({
    status() {
      return {
        configured: Boolean(config),
        account: config?.account ?? null,
        provider: config?.provider ?? null,
        accounts: [...accountNames],
        connected: Boolean(client && client.usable !== false),
        host: config?.host ?? null,
        port: config?.port ?? null,
        secure: config?.secure ?? null,
        gmail: client ? isGmail(client) : null,
        canSend: Boolean(config?.smtp),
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

    async search(query, { mailbox = "INBOX", limit, offset = 0, view = "summary", seconds } = {}) {
      const box = mailboxPath(mailbox);
      if (!["summary", "ids", "senders"].includes(view)) throw new TypeError('view must be "summary", "ids" or "senders".');
      const size = view === "ids" ? limitOf(limit, null, MAX_SELECTION) : view === "senders" ? limitOf(limit, 50, 1000) : limitOf(limit, 50, 200);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError("offset must be a non-negative integer.");
      const ms = secondsOf({ seconds });
      return withBudget(background, ms, () => withMailbox(box, { readOnly: true }, async (c, uidValidity) => {
        const all = await searchUids(c, query);
        if (view === "senders") {
          const rows = [];
          if (all.length) {
            for await (const m of c.fetch(uidSet(all), { uid: true, envelope: true, flags: true }, { uid: true })) {
              const from = m.envelope?.from?.[0];
              rows.push({ address: from?.address, name: from?.name, seen: has(m.flags, "\\Seen"), date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null });
            }
          }
          return { mailbox: box, uidValidity, total: all.length, ...groupSenders(rows, size) };
        }
        const page = size ? all.slice(offset, offset + size) : all.slice(offset);
        if (view === "ids") return { mailbox: box, uidValidity, total: all.length, offset, count: page.length, uids: uidSet(page) };
        const messages = await summaries(c, page, box);
        return { mailbox: box, uidValidity, total: all.length, offset, count: messages.length, messages };
      }));
    },

    get(uid, { mailbox = "INBOX", maxChars = 20000 } = {}) {
      if (!Number.isSafeInteger(uid) || uid < 1) throw new TypeError("uid must be a positive integer.");
      if (!Number.isSafeInteger(maxChars) || maxChars < 0 || maxChars > 500000)
        throw new RangeError("maxChars must be an integer between 0 and 500000.");
      const box = mailboxPath(mailbox);
      return withMailbox(box, { readOnly: true }, async (c, uidValidity) => {
        const gmail = isGmail(c);
        const message = await c.fetchOne(String(uid), { uid: true, source: true, flags: true, ...(gmail ? { labels: true, threadId: true } : {}) }, { uid: true });
        if (!message?.source) throw mailError("MAIL_MESSAGE_NOT_FOUND", `UID ${uid} is not in ${box}.`);
        const parsed = await parse(message.source);
        return {
          uidValidity,
          ...parsedMessage(parsed, {
            uid, mailbox: box, maxChars,
            flags: message.flags ? [...message.flags] : [],
            labels: message.labels ? [...message.labels] : null,
          }),
          ...(message.threadId ? { threadId: String(message.threadId) } : {}),
        };
      });
    },

    move: (selection, target, opts) => organize("move", selection, opts, { kind: "move", target: mailboxPath(target, "target") }),
    copy: (selection, target, opts) => organize("copy", selection, opts, { kind: "copy", target: mailboxPath(target, "target") }),
    archive: (selection, opts) => organize("archive", selection, opts, { kind: "move", special: "\\Archive", gmailUse: "\\All" }),
    trash: (selection, opts) => organize("trash", selection, opts, { kind: "move", special: "\\Trash" }),
    junk: (selection, opts) => organize("junk", selection, opts, { kind: "move", special: "\\Junk" }),
    setFlags: (selection, change, opts) => changeFlags("setFlags", selection, change, opts),
    markRead: (selection, opts) => changeFlags("markRead", selection, { add: ["\\Seen"] }, opts),
    markUnread: (selection, opts) => changeFlags("markUnread", selection, { remove: ["\\Seen"] }, opts),
    star: (selection, opts) => changeFlags("star", selection, { add: ["\\Flagged"] }, opts),
    unstar: (selection, opts) => changeFlags("unstar", selection, { remove: ["\\Flagged"] }, opts),
    label: (selection, change, opts) => changeFlags("label", selection, change, opts, { labels: true }),
    resume: async (op, opts) => execute(ops.load(op), continuationBudget("resume", opts)),
    undo,

    async deleteMailbox(target) {
      const box = mailboxPath(target, "path");
      const result = await removeEmptyMailbox(box);
      if (!result.deleted && result.reason === "not empty")
        throw mailError("MAIL_MAILBOX_NOT_EMPTY", `${box} still holds ${result.messages} messages; move them first.`);
      return { action: "deleteMailbox", path: box, deleted: result.deleted };
    },

    async createMailbox(target) {
      const box = mailboxPath(target, "path");
      const c = await connectedClient();
      if ((await c.list()).some((row) => row.path === box)) return { action: "createMailbox", path: box, created: false };
      const response = await c.mailboxCreate(box);
      return { action: "createMailbox", path: response?.path || box, created: Boolean(response?.created ?? true) };
    },

    async send(message, { draft = false } = {}) {
      return deliver("send", outgoingMessage(message, { draft, maxAttachmentBytes: MAX_ATTACHMENT_BYTES }), { draft });
    },

    async reply(uid, input, { mailbox = "INBOX", draft = false } = {}) {
      const response = responseInput(input, "reply", { maxAttachmentBytes: MAX_ATTACHMENT_BYTES });
      const { box, source } = await original(uid, mailbox);
      const message = replyMessage(source, response, { self: config?.user });
      if (!message.to.length) throw new TypeError("The original has no address to reply to; pass reply.to.");
      const result = await deliver("reply", message, { draft });
      return { ...result, inReplyTo: { uid, mailbox: box }, ...(draft ? {} : { answered: await markAnswered(uid, box) }) };
    },

    async forward(uid, input, { mailbox = "INBOX", draft = false } = {}) {
      const response = responseInput(input, "forward", { maxAttachmentBytes: MAX_ATTACHMENT_BYTES });
      const { box, source } = await original(uid, mailbox);
      return { ...(await deliver("forward", forwardMessage(source, response), { draft })), forwarded: { uid, mailbox: box } };
    },

    // Rewrites a saved draft: the given fields replace the draft's, the rest
    // (threading headers included) are kept. The old draft goes to Trash.
    async updateDraft(uid, input, { mailbox } = {}) {
      const changes = outgoingMessage(input, { draft: true, maxAttachmentBytes: MAX_ATTACHMENT_BYTES });
      const box = await draftsMailbox(mailbox);
      const { source } = await original(uid, box);
      const message = draftMessage(source);
      for (const key of Object.keys(input)) message[key] = changes[key];
      const saved = await deliver("updateDraft", message, { draft: true });
      return { ...saved, replaced: { uid, mailbox: box, trashed: await retireDraft(uid, box) } };
    },

    // Sends a saved draft as it is, then moves the draft to Trash.
    async sendDraft(uid, { mailbox } = {}) {
      const box = await draftsMailbox(mailbox);
      const { source } = await original(uid, box);
      const result = await deliver("sendDraft", draftMessage(source));
      return { ...result, draft: { uid, mailbox: box, trashed: await retireDraft(uid, box) } };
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
