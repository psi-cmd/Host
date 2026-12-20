// Outlook.com / Microsoft 365 backend of the mail capability over Microsoft
// Graph. Same methods as the IMAP backend (runtime.mjs); messages are
// addressed by Graph message id (a string) instead of an IMAP UID. Reads never
// change message state; writes are resumable operations (operations.mjs) whose
// per-message requests go through JSON $batch.
import { HostError } from "#host/errors.mjs";
import { outgoingMessage, responseInput, sentSummary, textHtml } from "./compose.mjs";
import { createGraphClient } from "./graph-client.mjs";
import { graphQuery, predicateFields } from "./graph-query.mjs";
import { MAX_SELECTION, selectionLimit, writeFields, flagList, groupSenders, limitOf, mailError, mailboxPath, searchQuery } from "./normalize.mjs";
import { continuationBudget, createOperations, invertEffective, reportOf, secondsOf, withBudget, writeBudget } from "./operations.mjs";

const SELECT = "id,subject,from,toRecipients,categories,internetMessageId,parentFolderId,hasAttachments";
// What a search page or snapshot of `query` must read.
const selectFor = (query, base) => {
  const fields = new Set([...base.split(","), ...predicateFields(searchQuery(query)).split(",")]);
  return [...fields].join(",");
};
// search() is one Host call: a scan that would take longer stops and says so.
const SCAN_MS = 15_000;
const STATE = "id,isRead,flag,categories";
const PAGE = 250;
const ID_PAGE = 1000;
// Graph's $search returns at most this many messages per query.
export const SEARCH_CAP = 1000;
// About 5 s of Outlook writes (measured: ~10 messages/s, also with parallel batches).
const CHUNK = 50;
const LIST_LIMIT = 50;

function address(entry) {
  return { name: entry?.emailAddress?.name || null, address: entry?.emailAddress?.address || null };
}

function flagsOf(message) {
  return [
    ...(message.isRead ? ["\\Seen"] : []),
    ...(message.flag?.flagStatus === "flagged" ? ["\\Flagged"] : []),
    ...(message.isDraft ? ["\\Draft"] : []),
  ];
}

function summary(message, mailbox) {
  return {
    id: message.id,
    mailbox,
    date: message.receivedDateTime || null,
    from: message.from ? [address(message.from)] : [],
    to: (message.toRecipients || []).map(address),
    subject: message.subject ?? "",
    messageId: message.internetMessageId || null,
    flags: flagsOf(message),
    categories: message.categories || [],
    threadId: message.conversationId || null,
    hasAttachments: Boolean(message.hasAttachments),
  };
}

function idList(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SELECTION ||
      !value.every((id) => typeof id === "string" && id.trim() && !/[\s/?#]/.test(id)))
    throw new TypeError(`ids must be an array of 1–${MAX_SELECTION} Outlook message ids from search().`);
  return [...new Set(value)];
}

const path = (id, suffix = "") => `/me/messages/${encodeURIComponent(id)}${suffix}`;

// Graph takes inline attachments up to a 4 MB request; base64 grows them by a third.
const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
const recipient = (e) => ({ emailAddress: { address: e.address, ...(e.name ? { name: e.name } : {}) } });
const fromRecipient = (r) => ({ name: r?.emailAddress?.name || null, address: r?.emailAddress?.address || "" });
const fileAttachment = (a) => ({
  "@odata.type": "#microsoft.graph.fileAttachment",
  name: a.filename,
  contentType: a.contentType || "application/octet-stream",
  contentBytes: a.content.toString("base64"),
});
const bodyOf = (m) => (m.html !== null ? { contentType: "HTML", content: m.html } : { contentType: "Text", content: m.text ?? "" });
const stripTags = (html) => html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

function graphMessage(m) {
  return {
    subject: m.subject,
    body: bodyOf(m),
    toRecipients: m.to.map(recipient),
    ccRecipients: m.cc.map(recipient),
    bccRecipients: m.bcc.map(recipient),
    ...(m.replyTo.length ? { replyTo: m.replyTo.map(recipient) } : {}),
    ...(m.attachments.length ? { attachments: m.attachments.map(fileAttachment) } : {}),
  };
}

function merged(current, extra) {
  const seen = new Set((current || []).map((r) => r?.emailAddress?.address?.toLowerCase()));
  return [...(current || []), ...extra.filter((e) => !seen.has(e.address.toLowerCase())).map(recipient)];
}

// Puts the note above the quoted original that createReply/createForward wrote.
function prependedBody(body, response) {
  const html = response.html ?? (response.text ? textHtml(response.text) : "");
  if (!html) return null;
  const current = body?.content || "";
  if (!body || /html/i.test(body.contentType || "html")) {
    const open = /<body[^>]*>/i.exec(current);
    const note = `<div>${html}</div><br>`;
    return { contentType: "HTML", content: open ? current.slice(0, open.index + open[0].length) + note + current.slice(open.index + open[0].length) : note + current };
  }
  return { contentType: "Text", content: `${response.text || stripTags(html)}\n\n${current}` };
}

function present(message, flag, labels) {
  if (labels) return (message.categories || []).some((c) => c.toLowerCase() === flag.toLowerCase());
  return flag.toLowerCase() === "\\seen" ? Boolean(message.isRead) : message.flag?.flagStatus === "flagged";
}

export function createGraphMailCapability({ connection, accountNames = [], fetchImpl = fetch, sleep, cacheDir = null, now, budgetMs, background = null } = {}) {
  if (!connection) throw new TypeError("graph mail capability requires a connection.");
  const graph = createGraphClient({ connection, fetchImpl, ...(sleep ? { sleep } : {}) });
  const ops = createOperations({ cacheDir, account: connection.account, ...(now ? { now } : {}), ...(budgetMs ? { budgetMs } : {}) });
  let connected = false;
  const mark = (value) => { connected = true; return value; };

  const messagesUrl = (folderId, select) => `/me/mailFolders/${encodeURIComponent(folderId)}/messages?$select=${select}`;

  // First page URL of a folder query: "filter" (the server applies every
  // condition; newest first, counted), "scan" (a $filter scan, newest first,
  // narrowed here by the predicate) or "search" (KQL relevance pages).
  function queryUrl(folderId, query, select, top) {
    const { search, filter, exact } = graphQuery(searchQuery(query));
    if (search) return { mode: "search", next: `${messagesUrl(folderId, select)}&$search=${encodeURIComponent(search)}&$top=${PAGE}` };
    return {
      mode: exact ? "filter" : "scan",
      next: `${messagesUrl(folderId, select)}&$filter=${encodeURIComponent(filter)}&$orderby=receivedDateTime desc${exact ? "&$count=true" : ""}&$top=${exact ? top : ID_PAGE}`,
    };
  }

  // Newest-first messages of one folder matching `query`, skipping `skip` (for search()).
  async function collect(folder, query, skip, take, select = selectFor(query, SELECT), timeMs) {
    const execution = background?.execution?.current();
    timeMs ??= execution ? Infinity : SCAN_MS;
    const { predicate } = graphQuery(searchQuery(query));
    const start = queryUrl(folder.id, query, select, Math.min(take + skip, 1000));
    if (start.mode === "filter") {
      const rows = [];
      let total = null;
      let next = start.next.replace(/&\$top=\d+$/, `&$top=${Math.min(take, 1000)}&$skip=${skip}`);
      const began = Date.now();
      while (next && rows.length < take && Date.now() - began < timeMs) {
        execution?.signal.throwIfAborted();
        const page = await graph.request("GET", next);
        total ??= page?.["@odata.count"] ?? null;
        rows.push(...(page?.value || []));
        next = page?.["@odata.nextLink"] || null;
      }
      const stopped = Boolean(next) && rows.length < take;
      return { rows: rows.slice(0, take), total, ...(stopped ? { incomplete: true, scanned: skip + rows.length } : {}) };
    }
    // Scans and $search pages are narrowed and skipped here.
    const rows = [];
    let seen = 0;
    let scanned = 0;
    let next = start.next;
    const began = Date.now();
    while (next && rows.length < take && Date.now() - began < timeMs) {
      execution?.signal.throwIfAborted();
      const page = await graph.request("GET", next);
      for (const message of page?.value || []) {
        scanned += 1;
        if (!predicate(message)) continue;
        if (seen++ < skip) continue;
        if (rows.length < take) rows.push(message);
      }
      next = page?.["@odata.nextLink"] || null;
    }
    rows.sort((a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime));
    const stopped = Boolean(next) && rows.length < take;
    return {
      rows,
      total: start.mode === "scan" && !next ? seen : null,
      capped: start.mode === "search" && scanned >= SEARCH_CAP,
      ...(stopped ? { incomplete: true, scanned } : {}),
    };
  }

  // ----- resumable writes -------------------------------------------------

  // Pages the selection's matches into the record (budgeted by operations.run).
  async function collectPage(record) {
    const state = record.collecting;
    const page = await graph.request("GET", state.next);
    if (state.mode === "filter") {
      record.total ??= page?.["@odata.count"] ?? null;
      for (const message of page?.value || []) {
        if (record.limit && record.pending.length >= record.limit) break;
        record.pending.push(message.id);
        remember(record, message);
      }
    } else if (state.mode === "scan") {
      const { predicate } = graphQuery(searchQuery(record.query));
      for (const message of page?.value || []) {
        state.scanned += 1;
        if (!predicate(message)) continue;
        if (record.limit && record.pending.length >= record.limit) { record.notSelected += 1; continue; }
        record.pending.push(message.id);
        remember(record, message);
      }
    } else {
      const { predicate } = graphQuery(searchQuery(record.query));
      for (const message of page?.value || []) {
        state.scanned += 1;
        if (predicate(message)) { state.rows.push([message.id, message.receivedDateTime]); remember(record, message); }
      }
      if (state.scanned >= SEARCH_CAP) record.capped = true;
    }
    state.next = page?.["@odata.nextLink"] || null;
    const full = state.mode === "filter" && record.limit && record.pending.length >= record.limit;
    if (state.next && !full) return;
    if (state.mode === "filter") {
      record.notSelected = record.total == null ? 0 : Math.max(0, record.total - record.pending.length);
    } else if (state.mode === "search") {
      const rows = state.rows.sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]));
      const chosen = record.limit ? rows.slice(0, record.limit) : rows;
      record.pending = chosen.map(([id]) => id);
      record.notSelected = rows.length - chosen.length;
    }
    record.collecting = null;
    if (record.state) for (const id of Object.keys(record.state)) if (!record.pending.includes(id)) delete record.state[id];
  }

  // Flag and label writes start from the state the snapshot already read.
  function remember(record, message) {
    if (record.kind !== "flags") return;
    (record.state ??= {})[message.id] = { isRead: Boolean(message.isRead), flag: message.flag || null, categories: message.categories || [] };
  }

  function sort(ids, replies) {
    const done = [];
    const missing = [];
    const failed = [];
    replies.forEach((reply, i) => {
      if (reply.status >= 200 && reply.status < 300) done.push(ids[i]);
      else if (reply.status === 404) missing.push(ids[i]);
      else failed.push({ id: ids[i], status: reply.status, code: reply.body?.error?.code || null });
    });
    return { done, missing, failed };
  }

  function stepFor(record) {
    if (record.kind === "move" || record.kind === "copy") {
      return async (chunk) => {
        const replies = await graph.batch(chunk.map((id) => ({ method: "POST", url: path(id, `/${record.kind}`), body: { destinationId: record.targetId } })));
        const outcome = sort(chunk, replies);
        const map = {};
        replies.forEach((reply, i) => { if (reply.status < 300 && reply.body?.id) map[chunk[i]] = reply.body.id; });
        return { ...outcome, map };
      };
    }
    const pairs = record.groups
      ? Object.keys(record.groups).map((key) => [key[0], key.slice(1)])
      : [...(record.add || []).map((f) => ["+", f]), ...(record.remove || []).map((f) => ["-", f])];
    const groups = record.groups ? Object.fromEntries(Object.entries(record.groups).map(([k, ids]) => [k, new Set(ids)])) : null;
    return async (chunk) => {
      const known = record.state || {};
      const unknown = chunk.filter((id) => !known[id]);
      const read = unknown.length ? await graph.batch(unknown.map((id) => ({ method: "GET", url: path(id, `?$select=${STATE}`) }))) : [];
      const { missing, failed } = sort(unknown, read);
      const prior = new Map([
        ...chunk.filter((id) => known[id]).map((id) => [id, known[id]]),
        ...unknown.map((id, i) => [id, read[i]]).filter(([, r]) => r.status < 300).map(([id, r]) => [id, r.body || {}]),
      ]);
      for (const id of chunk) delete known[id];
      const bodies = new Map();
      const effective = {};
      for (const [sign, flag] of pairs) {
        const key = sign + flag;
        effective[key] = [];
        for (const id of chunk) {
          const message = prior.get(id);
          if (!message || (groups && !groups[key].has(id)) || present(message, flag, record.labels) === (sign === "+")) continue;
          const body = bodies.get(id) ?? {};
          if (record.labels) {
            const current = body.categories ?? [...(message.categories || [])];
            body.categories = sign === "+" ? [...current, flag] : current.filter((c) => c.toLowerCase() !== flag.toLowerCase());
          } else if (flag.toLowerCase() === "\\seen") {
            body.isRead = sign === "+";
          } else {
            body.flag = { flagStatus: sign === "+" ? "flagged" : "notFlagged" };
          }
          bodies.set(id, body);
          effective[key].push(id);
        }
      }
      const targets = [...bodies.keys()];
      const written = targets.length ? await graph.batch(targets.map((id) => ({ method: "PATCH", url: path(id), body: bodies.get(id) }))) : [];
      const bad = new Set();
      written.forEach((reply, i) => {
        if (reply.status < 300) return;
        bad.add(targets[i]);
        if (reply.status === 404) missing.push(targets[i]);
        else failed.push({ id: targets[i], status: reply.status, code: reply.body?.error?.code || null });
      });
      for (const key of Object.keys(effective)) effective[key] = effective[key].filter((id) => !bad.has(id));
      return { done: chunk.filter((id) => prior.has(id) && !bad.has(id)), missing, failed, effective };
    };
  }

  function report(record) {
    const short = (list) => (list.length <= LIST_LIMIT ? { list } : null);
    return reportOf(record, (r) => {
      const ids = short(r.done);
      const out = ids ? { ids: ids.list } : { idsOmitted: true };
      if (r.kind !== "flags") {
        const entries = Object.entries(r.map);
        if (entries.length <= LIST_LIMIT) out.idMap = Object.fromEntries(entries);
      } else {
        out.changed = Object.fromEntries(Object.entries(r.effective).map(([k, list]) => [k, list.length]));
      }
      if (r.missing.length) Object.assign(out, { missingCount: r.missing.length, ...(r.missing.length <= LIST_LIMIT ? { missing: r.missing } : {}) });
      if (r.undoOf) out.undoOf = r.undoOf;
      return out;
    });
  }

  async function execute(record, ms) {
    await withBudget(background, ms, (execution) => ops.run(record, { execution, collect: collectPage, step: stepFor(record), chunkSize: CHUNK, budgetMs: ms ?? undefined }));
    return mark(report(record));
  }

  function selectionOf(selection) {
    if (Array.isArray(selection)) return { ids: idList(selection) };
    if (selection && typeof selection === "object") {
      const limit = selectionLimit(selection);
      if ("thread" in selection) {
        if (typeof selection.thread !== "string" || !selection.thread.trim()) throw new TypeError("selection.thread must be a threadId from search().");
        return { query: { threadId: selection.thread }, limit };
      }
      return { query: selection.query, limit };
    }
    throw new TypeError("selection must be an array of ids, {query, limit?} or {thread, limit?}.");
  }

  async function organize(action, selection, opts, fields) {
    const ms = writeBudget(action, opts);
    const { mailbox = "INBOX" } = opts || {};
    const chosen = selectionOf(selection);
    if (chosen.query) graphQuery(searchQuery(chosen.query));
    const source = await graph.folder(mailboxPath(mailbox));
    let destination = null;
    if (fields.target) destination = await graph.folder(mailboxPath(fields.target, "target"));
    if (fields.special) {
      destination = await graph.specialFolder(fields.special);
      if (!destination) throw mailError("MAIL_SPECIAL_MAILBOX_MISSING", `This account has no ${fields.special} folder; use move(selection, target) instead.`);
    }
    if (destination && destination.id === source.id)
      throw mailError("MAIL_SAME_MAILBOX", fields.special ? `Messages are already in ${destination.path}.` : `Target ${destination.path} is the source mailbox.`);
    const record = ops.create({
      action, kind: fields.kind, mailbox: source.path, sourceId: source.id,
      ...(destination ? { target: destination.path, targetId: destination.id } : {}),
      ...(fields.add ? { add: fields.add, remove: fields.remove } : {}), ...(fields.labels ? { labels: true } : {}),
      ...(chosen.query ? { query: chosen.query, limit: chosen.limit, collecting: { ...queryUrl(source.id, chosen.query, selectFor(chosen.query, fields.kind === "flags" ? "id,categories" : "id"), ID_PAGE), scanned: 0, rows: [] } } : {}),
      pending: chosen.ids || [],
    });
    return execute(record, ms);
  }

  function patchFlags(action, selection, { add = [], remove = [] }, opts, { labels = false } = {}) {
    return organize(action, selection, opts, { kind: "flags", add, remove, labels });
  }

  function setFlags(selection, change, opts) {
    const { add, remove } = writeFields(change, "setFlags", ["add", "remove"]);
    const adding = flagList(add, "add");
    const removing = flagList(remove, "remove");
    if (!adding.length && !removing.length) throw new TypeError("setFlags needs add or remove.");
    for (const flag of [...adding, ...removing]) {
      const key = flag.toLowerCase();
      if (key === "\\deleted") throw mailError("MAIL_FLAG_FORBIDDEN", "Setting \\Deleted is not supported; use trash() instead.");
      if (key !== "\\seen" && key !== "\\flagged")
        throw mailError("MAIL_FLAG_UNSUPPORTED", `Outlook accounts support only \\Seen and \\Flagged; ${flag} has no Graph equivalent (use label() for categories).`);
    }
    return patchFlags("setFlags", selection, { add: adding, remove: removing }, opts);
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
    if (record.kind === "copy") throw mailError("MAIL_UNDO_UNSUPPORTED", "A copy is not undone automatically; trash the copies (idMap values) if they are not wanted.");
    if (record.kind === "move") {
      return execute(ops.create({
        action: "undo", undoOf: record.id, kind: "move",
        mailbox: record.target, sourceId: record.targetId, target: record.mailbox, targetId: record.sourceId,
        pending: Object.values(record.map),
      }), ms);
    }
    const groups = invertEffective(record.effective);
    return execute(ops.create({
      action: "undo", undoOf: record.id, kind: "flags", mailbox: record.mailbox, sourceId: record.sourceId,
      ...(record.labels ? { labels: true } : {}), groups, pending: [...new Set(Object.values(groups).flat())],
    }), ms);
  }

  // ----- sending ----------------------------------------------------------

  function requireSend() {
    if (connection.canSend === false)
      throw mailError("MAIL_SEND_NOT_GRANTED", `Account ${connection.account} has no sending grant; run npm run mail:login -- ${connection.provider} ${connection.account} again to allow it.`);
  }

  async function draftsPath() {
    return (await graph.specialFolder("\\Drafts"))?.path || "Drafts";
  }

  const notFound = (error, id) => (error.code === "MAIL_GRAPH_NOT_FOUND" ? mailError("MAIL_MESSAGE_NOT_FOUND", `Message ${id} was not found.`, { cause: error }) : error);

  // Replies and forwards start as a Graph draft (which carries the quote,
  // threading and default recipients), get the note, extra recipients and
  // attachments, and are then sent unless only a draft was asked for.
  async function respond(action, id, response, { create, body, draft }) {
    const [messageId] = idList([id]);
    if (!draft) requireSend();
    let created;
    try {
      created = await graph.request("POST", path(messageId, `/${create}`), { body });
    } catch (error) {
      throw notFound(error, messageId);
    }
    const fields = {
      toRecipients: merged(created.toRecipients, response.to),
      ccRecipients: merged(created.ccRecipients, response.cc),
      bccRecipients: merged(created.bccRecipients, response.bcc),
    };
    if (!fields.toRecipients.length && !fields.ccRecipients.length && !fields.bccRecipients.length)
      throw new TypeError(`${action} has no recipients; pass to.`);
    const newBody = prependedBody(created.body, response);
    await graph.request("PATCH", path(created.id), { body: { ...fields, ...(newBody ? { body: newBody } : {}) } });
    for (const attachment of response.attachments)
      await graph.request("POST", path(created.id, "/attachments"), { body: fileAttachment(attachment) });
    const summary = {
      to: fields.toRecipients.map((r) => fromRecipient(r).address),
      cc: fields.ccRecipients.map((r) => fromRecipient(r).address),
      bcc: fields.bccRecipients.map((r) => fromRecipient(r).address),
      subject: created.subject ?? "",
      attachments: response.attachments.map((a) => a.filename),
    };
    const source = action === "reply" ? { inReplyTo: { id: messageId } } : { forwarded: { id: messageId } };
    if (draft) return mark({ action, draft: true, id: created.id, mailbox: await draftsPath(), ...summary, ...source });
    await graph.request("POST", path(created.id, "/send"));
    return mark({ action, sent: true, ...summary, ...source });
  }

  return Object.freeze({
    status() {
      return {
        configured: true,
        account: connection.account,
        provider: connection.provider,
        api: "graph",
        accounts: [...accountNames],
        connected,
        host: "graph.microsoft.com",
        port: null,
        secure: true,
        gmail: false,
        canSend: connection.canSend !== false,
      };
    },

    async mailboxes() {
      // Counts change with every write; the cached tree only serves path lookups.
      graph.forgetFolders();
      const { rows } = await graph.folders();
      return mark({ gmail: false, mailboxes: rows.map(({ id, path: p, name, specialUse, messages, unseen }) => ({ path: p, name, specialUse, id, messages, unseen })) });
    },

    async search(query, { mailbox = "INBOX", limit, offset = 0, view = "summary", seconds } = {}) {
      if (!["summary", "ids", "senders"].includes(view)) throw new TypeError('view must be "summary", "ids" or "senders".');
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError("offset must be a non-negative integer.");
      const ms = secondsOf({ seconds });
      const folder = await graph.folder(mailboxPath(mailbox));
      if (view === "senders") {
        const size = limitOf(limit, 50, 1000);
        const { rows, total, capped, incomplete, scanned } = await withBudget(background, ms, () =>
          collect(folder, query, 0, Infinity, selectFor(query, "id,from,isRead,receivedDateTime"), ms));
        const grouped = groupSenders(rows.map((m) => ({ address: m.from?.emailAddress?.address, name: m.from?.emailAddress?.name, seen: m.isRead, date: m.receivedDateTime })), size);
        return mark({ mailbox: folder.path, total: total ?? (incomplete ? null : rows.length), counted: rows.length, ...grouped, ...(capped ? { capped: true } : {}), ...(incomplete ? { incomplete, scanned } : {}) });
      }
      if (view === "ids") {
        const size = limitOf(limit, 1000, 5000);
        const { rows, total, capped, incomplete, scanned } = await collect(folder, query, offset, size, selectFor(query, "id"), ms);
        return mark({ mailbox: folder.path, total, offset, count: rows.length, ids: rows.map((m) => m.id), ...(capped ? { capped: true } : {}), ...(incomplete ? { incomplete, scanned } : {}) });
      }
      const size = limitOf(limit, 50, 200);
      const { rows, total, capped, incomplete, scanned } = await collect(folder, query, offset, size, undefined, ms);
      return mark({ mailbox: folder.path, total, offset, count: rows.length, messages: rows.map((m) => summary(m, folder.path)), ...(capped ? { capped: true } : {}), ...(incomplete ? { incomplete, scanned } : {}) });
    },

    async get(id, { maxChars = 20000 } = {}) {
      const [messageId] = idList([id]);
      if (!Number.isSafeInteger(maxChars) || maxChars < 0 || maxChars > 500000)
        throw new RangeError("maxChars must be an integer between 0 and 500000.");
      let message;
      try {
        message = await graph.request("GET", path(messageId, `?$select=${SELECT},ccRecipients,replyTo,body,internetMessageHeaders`), {
          headers: { prefer: 'outlook.body-content-type="text"' },
        });
      } catch (error) {
        throw notFound(error, messageId);
      }
      const attachments = message.hasAttachments
        ? (await graph.request("GET", path(messageId, "/attachments?$select=name,contentType,size")))?.value || []
        : [];
      const { rows } = await graph.folders();
      const header = (name) => (message.internetMessageHeaders || []).find((h) => h.name?.toLowerCase() === name)?.value || null;
      const text = String(message.body?.content || "");
      return mark({
        ...summary(message, rows.find((row) => row.id === message.parentFolderId)?.path || null),
        cc: (message.ccRecipients || []).map(address),
        replyTo: (message.replyTo || []).map(address),
        listId: header("list-id"),
        listUnsubscribe: header("list-unsubscribe"),
        text: text.length > maxChars ? text.slice(0, maxChars) : text,
        textTruncated: text.length > maxChars,
        textLength: text.length,
        htmlAvailable: message.body?.contentType === "html",
        attachments: attachments.map((item) => ({ filename: item.name || null, contentType: item.contentType || null, size: item.size ?? null })),
      });
    },

    move: (selection, target, opts) => organize("move", selection, opts, { kind: "move", target }),
    copy: (selection, target, opts) => organize("copy", selection, opts, { kind: "copy", target }),
    archive: (selection, opts) => organize("archive", selection, opts, { kind: "move", special: "\\Archive" }),
    trash: (selection, opts) => organize("trash", selection, opts, { kind: "move", special: "\\Trash" }),
    junk: (selection, opts) => organize("junk", selection, opts, { kind: "move", special: "\\Junk" }),
    setFlags,
    markRead: (selection, opts) => patchFlags("markRead", selection, { add: ["\\Seen"] }, opts),
    markUnread: (selection, opts) => patchFlags("markUnread", selection, { remove: ["\\Seen"] }, opts),
    star: (selection, opts) => patchFlags("star", selection, { add: ["\\Flagged"] }, opts),
    unstar: (selection, opts) => patchFlags("unstar", selection, { remove: ["\\Flagged"] }, opts),

    // Outlook categories play the role of Gmail labels.
    label(selection, change, opts) {
      const { add, remove } = writeFields(change, "label", ["add", "remove"]);
      const adding = flagList(add, "add", { labels: true });
      const removing = flagList(remove, "remove", { labels: true });
      if (!adding.length && !removing.length) throw new TypeError("label needs add or remove.");
      return patchFlags("label", selection, { add: adding, remove: removing }, opts, { labels: true });
    },
    resume: async (op, opts) => execute(ops.load(op), continuationBudget("resume", opts)),
    undo,

    // Deletes a folder only while it holds no messages and no subfolders.
    async deleteMailbox(target) {
      const folder = await graph.folder(mailboxPath(target, "path"));
      if (folder.specialUse) throw mailError("MAIL_MAILBOX_PROTECTED", `${folder.path} is the account's ${folder.specialUse} folder.`);
      const { rows } = await graph.folders();
      const children = rows.filter((row) => row.path.toLowerCase().startsWith(`${folder.path.toLowerCase()}/`));
      if (folder.messages > 0 || children.length)
        throw mailError("MAIL_MAILBOX_NOT_EMPTY", `${folder.path} still holds ${folder.messages} messages${children.length ? ` and ${children.length} subfolders` : ""}; move them first.`);
      await graph.request("DELETE", `/me/mailFolders/${encodeURIComponent(folder.id)}`);
      graph.forgetFolders();
      return mark({ action: "deleteMailbox", path: folder.path, deleted: true });
    },

    async createMailbox(target) {
      const wanted = mailboxPath(target, "path").split("/").map((part) => part.trim()).filter(Boolean);
      const { rows } = await graph.folders();
      let parent = null;
      let created = false;
      for (let depth = 1; depth <= wanted.length; depth += 1) {
        const prefix = wanted.slice(0, depth).join("/");
        const existing = rows.find((row) => row.path.toLowerCase() === prefix.toLowerCase());
        if (existing) { parent = existing; continue; }
        const url = parent ? `/me/mailFolders/${encodeURIComponent(parent.id)}/childFolders` : "/me/mailFolders";
        const folder = await graph.request("POST", url, { body: { displayName: wanted[depth - 1] } });
        parent = { id: folder.id, path: prefix };
        rows.push({ ...parent, name: wanted[depth - 1], specialUse: null, messages: 0, unseen: 0 });
        created = true;
      }
      // New folders were added to the cached tree above; rereading the whole
      // tree after each one made creating 40 rule folders take minutes.
      return mark({ action: "createMailbox", path: wanted.join("/"), created });
    },

    async send(input, { draft = false } = {}) {
      const message = outgoingMessage(input, { draft, maxAttachmentBytes: MAX_ATTACHMENT_BYTES });
      const summary = sentSummary(message);
      if (draft) {
        const created = await graph.request("POST", "/me/messages", { body: graphMessage(message) });
        return mark({ action: "send", draft: true, id: created.id, mailbox: await draftsPath(), ...summary });
      }
      requireSend();
      await graph.request("POST", "/me/sendMail", { body: { message: graphMessage(message), saveToSentItems: true } });
      return mark({ action: "send", sent: true, ...summary });
    },

    async reply(id, input, { draft = false } = {}) {
      const response = responseInput(input, "reply", { maxAttachmentBytes: MAX_ATTACHMENT_BYTES });
      return respond("reply", id, response, { create: response.all ? "createReplyAll" : "createReply", body: {}, draft });
    },

    async forward(id, input, { draft = false } = {}) {
      const response = responseInput(input, "forward", { maxAttachmentBytes: MAX_ATTACHMENT_BYTES });
      if (!response.to.length && !response.cc.length && !response.bcc.length)
        throw new TypeError("forward needs at least one of to, cc or bcc.");
      return respond("forward", id, { ...response, to: [] }, { create: "createForward", body: { toRecipients: response.to.map(recipient) }, draft });
    },

    // Changes the given fields of a draft; attachments given are added.
    async updateDraft(id, input) {
      const [messageId] = idList([id]);
      const changes = outgoingMessage(input, { draft: true, maxAttachmentBytes: MAX_ATTACHMENT_BYTES });
      const keys = Object.keys(input);
      const full = graphMessage(changes);
      const fields = {};
      if (keys.includes("to")) fields.toRecipients = full.toRecipients;
      if (keys.includes("cc")) fields.ccRecipients = full.ccRecipients;
      if (keys.includes("bcc")) fields.bccRecipients = full.bccRecipients;
      if (keys.includes("replyTo")) fields.replyTo = changes.replyTo.map(recipient);
      if (keys.includes("subject")) fields.subject = changes.subject;
      if (keys.includes("text") || keys.includes("html")) fields.body = bodyOf(changes);
      try {
        if (Object.keys(fields).length) await graph.request("PATCH", path(messageId), { body: fields });
        for (const attachment of changes.attachments)
          await graph.request("POST", path(messageId, "/attachments"), { body: fileAttachment(attachment) });
      } catch (error) {
        throw notFound(error, messageId);
      }
      return mark({ action: "updateDraft", draft: true, id: messageId, mailbox: await draftsPath(), updated: keys });
    },

    async sendDraft(id) {
      const [messageId] = idList([id]);
      requireSend();
      try {
        await graph.request("POST", path(messageId, "/send"));
      } catch (error) {
        throw notFound(error, messageId);
      }
      return mark({ action: "sendDraft", sent: true, id: messageId });
    },

    async disconnect() {
      connection.invalidate?.();
      graph.forgetFolders();
      connected = false;
      return { disconnected: true };
    },
  });
}

