// Outlook.com backend of the mail capability over Microsoft Graph. Same
// methods as the IMAP backend (runtime.mjs); messages are addressed by Graph
// message id (a string) instead of an IMAP UID, and uidValidity does not apply.
// Reads never change message state; writes go through JSON $batch and report
// per-message outcomes (ids, missing, failed).
import { HostError } from "../../host/errors.mjs";
import { createGraphClient } from "./graph-client.mjs";
import { graphQuery } from "./graph-query.mjs";
import { MAX_SELECTION, flagList, limitOf, mailError, mailboxPath, searchQuery } from "./normalize.mjs";

const SELECT = "id,subject,from,toRecipients,receivedDateTime,sentDateTime,isRead,isDraft,flag,categories,internetMessageId,conversationId,parentFolderId,hasAttachments";
const DEFAULT_SELECTION = 200;
const PAGE = 250;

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

export function createGraphMailCapability({ connection, accountNames = [], fetchImpl = fetch, sleep } = {}) {
  if (!connection) throw new TypeError("graph mail capability requires a connection.");
  const graph = createGraphClient({ connection, fetchImpl, ...(sleep ? { sleep } : {}) });
  let connected = false;
  const mark = (value) => { connected = true; return value; };

  // Newest-first messages of one folder matching `query`, skipping `skip`.
  async function collect(folder, query, skip, take) {
    const { search, filter, predicate } = graphQuery(searchQuery(query));
    const base = `/me/mailFolders/${encodeURIComponent(folder.id)}/messages?$select=${SELECT}`;
    if (filter) {
      const rows = [];
      let total = null;
      let next = `${base}&$filter=${encodeURIComponent(filter)}&$orderby=receivedDateTime desc&$count=true&$top=${Math.min(take, 1000)}&$skip=${skip}`;
      while (next && rows.length < take) {
        const page = await graph.request("GET", next);
        total ??= page?.["@odata.count"] ?? null;
        rows.push(...(page?.value || []));
        next = page?.["@odata.nextLink"] || null;
      }
      const taken = rows.slice(0, take);
      return { rows: taken, total, remaining: total === null ? null : Math.max(0, total - skip - taken.length) };
    }
    // $search returns relevance pages without $skip/$count; filter and skip here.
    const rows = [];
    let seen = 0;
    let next = `${base}&$search=${encodeURIComponent(search)}&$top=${PAGE}`;
    while (next && rows.length < take) {
      const page = await graph.request("GET", next);
      for (const message of page?.value || []) {
        if (!predicate(message)) continue;
        if (seen++ < skip) continue;
        if (rows.length < take) rows.push(message);
      }
      next = page?.["@odata.nextLink"] || null;
    }
    rows.sort((a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime));
    return { rows, total: null, remaining: next ? null : 0 };
  }

  // Resolves a selection, runs one Graph request per message, and sorts the
  // per-message replies into done / missing / failed.
  async function organize(action, selection, opts, { prepare = async () => ({}), preload = async () => null, requestFor, resultOf = () => null }) {
    const { mailbox = "INBOX" } = opts || {};
    const source = await graph.folder(mailboxPath(mailbox));
    const byQuery = selection && typeof selection === "object" && !Array.isArray(selection);
    if (byQuery && !("query" in selection)) throw new TypeError("selection object must have a query property.");
    let ids;
    let remaining;
    if (byQuery) {
      const found = await collect(source, selection.query, 0, limitOf(selection.limit, DEFAULT_SELECTION, MAX_SELECTION));
      ids = found.rows.map((message) => message.id);
      remaining = found.remaining;
    } else {
      ids = idList(selection);
    }
    const extra = await prepare(source);
    const loaded = ids.length ? await preload(ids) : null;
    // requestFor may return null for a message already known to be missing.
    const planned = ids.map((id) => requestFor(id, extra, loaded));
    const sent = planned.filter(Boolean);
    const sentReplies = sent.length ? await graph.batch(sent) : [];
    let cursor = 0;
    const replies = planned.map((item) => (item ? sentReplies[cursor++] : { status: 404, body: null }));
    const done = [];
    const missing = [];
    const failed = [];
    const idMap = {};
    replies.forEach((reply, i) => {
      if (reply.status >= 200 && reply.status < 300) {
        done.push(ids[i]);
        const mapped = resultOf(reply);
        if (mapped) idMap[ids[i]] = mapped;
      } else if (reply.status === 404) {
        missing.push(ids[i]);
      } else {
        failed.push({ id: ids[i], status: reply.status, code: reply.body?.error?.code || null });
      }
    });
    if (ids.length && !done.length && failed.length)
      throw new HostError("MAIL_OPERATION_FAILED", `${action} failed for every message (first: ${failed[0].status} ${failed[0].code || ""}).`, { details: { failed } });
    return mark({
      action, mailbox: source.path, ...extra, count: done.length, ids: done,
      ...(missing.length ? { missing } : {}), ...(failed.length ? { failed } : {}),
      ...(byQuery ? { remaining } : {}), ...(Object.keys(idMap).length ? { idMap } : {}),
    });
  }

  function transfer(action, kind, selection, target, opts) {
    let destination;
    return organize(action, selection, opts, {
      prepare: async (source) => {
        destination = await graph.folder(mailboxPath(target, "target"));
        if (destination.id === source.id) throw mailError("MAIL_SAME_MAILBOX", `Target ${destination.path} is the source mailbox.`);
        return { target: destination.path };
      },
      requestFor: (id) => ({ method: "POST", url: path(id, `/${kind}`), body: { destinationId: destination.id } }),
      resultOf: (reply) => reply.body?.id || null,
    });
  }

  function special(action, use, selection, opts) {
    let destination;
    return organize(action, selection, opts, {
      prepare: async (source) => {
        destination = await graph.specialFolder(use);
        if (!destination) throw mailError("MAIL_SPECIAL_MAILBOX_MISSING", `This account has no ${use} folder; use move(selection, target) instead.`);
        if (destination.id === source.id) throw mailError("MAIL_SAME_MAILBOX", `Messages are already in ${destination.path}.`);
        return { target: destination.path };
      },
      requestFor: (id) => ({ method: "POST", url: path(id, "/move"), body: { destinationId: destination.id } }),
      resultOf: (reply) => reply.body?.id || null,
    });
  }

  function patch(action, selection, fields, opts) {
    return organize(action, selection, opts, {
      requestFor: (id) => ({ method: "PATCH", url: path(id), body: fields }),
    });
  }

  function setFlags(selection, { add, remove } = {}, opts) {
    const adding = flagList(add, "add");
    const removing = flagList(remove, "remove");
    if (!adding.length && !removing.length) throw new TypeError("setFlags needs add or remove.");
    const fields = {};
    for (const [flags, on] of [[adding, true], [removing, false]]) {
      for (const flag of flags) {
        const key = flag.toLowerCase();
        if (key === "\\deleted") throw mailError("MAIL_FLAG_FORBIDDEN", "Setting \\Deleted is not supported; use trash() instead.");
        if (key === "\\seen") fields.isRead = on;
        else if (key === "\\flagged") fields.flag = { flagStatus: on ? "flagged" : "notFlagged" };
        else throw mailError("MAIL_FLAG_UNSUPPORTED", `Outlook accounts support only \\Seen and \\Flagged; ${flag} has no Graph equivalent (use label() for categories).`);
      }
    }
    return patch("setFlags", selection, fields, opts);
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
      };
    },

    async mailboxes() {
      const { rows } = await graph.folders();
      return mark({ gmail: false, mailboxes: rows.map(({ id, path: p, name, specialUse, messages, unseen }) => ({ path: p, name, specialUse, id, messages, unseen })) });
    },

    async search(query, { mailbox = "INBOX", limit, offset = 0 } = {}) {
      const size = limitOf(limit, 50, 200);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError("offset must be a non-negative integer.");
      const folder = await graph.folder(mailboxPath(mailbox));
      const { rows, total } = await collect(folder, query, offset, size);
      return mark({ mailbox: folder.path, total, offset, count: rows.length, messages: rows.map((m) => summary(m, folder.path)) });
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
        if (error.code === "MAIL_GRAPH_NOT_FOUND") throw mailError("MAIL_MESSAGE_NOT_FOUND", `Message ${messageId} was not found.`, { cause: error });
        throw error;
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

    move: (selection, target, opts) => transfer("move", "move", selection, target, opts),
    copy: (selection, target, opts) => transfer("copy", "copy", selection, target, opts),
    archive: (selection, opts) => special("archive", "\\Archive", selection, opts),
    trash: (selection, opts) => special("trash", "\\Trash", selection, opts),
    junk: (selection, opts) => special("junk", "\\Junk", selection, opts),
    setFlags,
    markRead: (selection, opts) => patch("markRead", selection, { isRead: true }, opts),
    markUnread: (selection, opts) => patch("markUnread", selection, { isRead: false }, opts),
    star: (selection, opts) => patch("star", selection, { flag: { flagStatus: "flagged" } }, opts),
    unstar: (selection, opts) => patch("unstar", selection, { flag: { flagStatus: "notFlagged" } }, opts),

    // Outlook categories play the role of Gmail labels.
    label(selection, { add, remove } = {}, opts) {
      const adding = flagList(add, "add", { labels: true });
      const removing = flagList(remove, "remove", { labels: true });
      if (!adding.length && !removing.length) throw new TypeError("label needs add or remove.");
      return organize("label", selection, opts, {
        prepare: async () => ({ add: adding, remove: removing }),
        preload: async (ids) => {
          const replies = await graph.batch(ids.map((id) => ({ method: "GET", url: path(id, "?$select=categories") })));
          return new Map(ids.map((id, i) => [id, replies[i]]));
        },
        requestFor: (id, _extra, current) => {
          const reply = current.get(id);
          if (reply.status === 404) return null;
          if (reply.status >= 300) throw new HostError("MAIL_GRAPH_FAILED", `Reading categories of ${id} failed: ${reply.status}.`);
          const drop = new Set(removing.map((c) => c.toLowerCase()));
          const categories = [...new Set([...(reply.body?.categories || []).filter((c) => !drop.has(c.toLowerCase())), ...adding])];
          return { method: "PATCH", url: path(id), body: { categories } };
        },
      });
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
      if (created) graph.forgetFolders();
      return mark({ action: "createMailbox", path: wanted.join("/"), created });
    },

    async disconnect() {
      connection.invalidate?.();
      graph.forgetFolders();
      connected = false;
      return { disconnected: true };
    },
  });
}
