import fs from "node:fs";
import path from "node:path";

const SESSION_FILE = "session.txt";
// A StringSession auth key must not be used by two live clients at once.
const ACTIVE_SESSIONS = globalThis[Symbol.for("host.telegram.activeSessions")]
  ??= new Map();

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

function limitOf(value, defaultLimit = 30, cap = 100) {
  if (value === undefined) return defaultLimit;
  if (!Number.isInteger(value) || value < 1 || value > cap)
    throw new RangeError(`limit must be an integer between 1 and ${cap}.`);
  return value;
}

function intOrUndefined(value, name) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || value < 0)
    throw new TypeError(`${name} must be a non-negative integer.`);
  return value;
}

function messageId(value, name = "messageId") {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new TypeError(`${name} must be a positive integer.`);
  return value;
}

function textOf(value, name = "text") {
  if (typeof value !== "string" || !value.length)
    throw new TypeError(`${name} must be a non-empty string.`);
  return value;
}

function sendOptions(opts = {}) {
  const { replyToId, silent, parseMode, linkPreview } = opts;
  return {
    ...(replyToId == null ? {} : { replyTo: messageId(replyToId, "replyToId") }),
    ...(silent == null ? {} : { silent: Boolean(silent) }),
    ...(linkPreview == null ? {} : { linkPreview: Boolean(linkPreview) }),
    // Telegram's default Markdown parser would otherwise change literal text.
    ...(parseMode == null ? { formattingEntities: [] } : { parseMode }),
  };
}

function dateBefore(value) {
  if (value === undefined || value === null) return undefined;
  if (Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new TypeError("before must be an ISO date string or Unix seconds.");
  return Math.floor(Date.parse(value) / 1000);
}

function peerId(value) {
  return value == null ? null : String(value);
}

function richInline(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(richInline).join("");
  if (value.texts) return richInline(value.texts);
  if (value.text != null) return richInline(value.text);
  return "";
}

function richBlock(block) {
  if (block?.rows) {
    const rows = block.rows.map((row) => (row.cells || []).map((cell) =>
      richInline(cell.text).replace(/\|/g, "\\|")));
    if (!rows.length) return "";
    const format = (cells) => `| ${cells.join(" | ")} |`;
    return [format(rows[0]), format(rows[0].map(() => "---")),
      ...rows.slice(1).map(format)].join("\n");
  }
  if (block?.items) return block.items.map((item) => {
    const parts = item.blocks?.map(richBlock).filter(Boolean);
    return parts?.length ? parts.join("\n") : richInline(item.text);
  }).filter(Boolean).join("\n");
  if (block?.blocks) return block.blocks.map(richBlock).filter(Boolean).join("\n\n");
  return richInline(block?.text);
}

function richText(richMessage) {
  return (richMessage?.blocks || []).map(richBlock).filter(Boolean).join("\n\n");
}

function normalized(message, chat = null) {
  if (!message) return null;
  const date = message.date instanceof Date
    ? Math.floor(message.date.getTime() / 1000)
    : (Number.isFinite(Number(message.date)) ? Number(message.date) : null);
  const peer = message.chat;
  const isChannel = peer?.className === "Channel" || peer?._ === "channel";
  const publicUsername = isChannel ? String(peer.username || "").trim() : "";
  return {
    id: message.id,
    chatId: peerId(message.chatId),
    chatTitle: message.chat?.title || message.chat?.firstName || null,
    senderId: peerId(message.senderId),
    date,
    text: message.message || message.text || richText(message.richMessage),
    replyToId: message.replyTo?.replyToMsgId ?? null,
    mediaType: message.media?.className || message.media?._ || null,
    url: publicUsername && message.id
      ? `https://t.me/${publicUsername}/${message.id}` : null,
  };
}

function sessionPath(cacheDir) {
  return path.join(cacheDir, SESSION_FILE);
}

export function createTelegramCapability({ secrets = {}, cacheDir, makeClient, env = process.env } = {}) {
  if (!cacheDir) throw new TypeError("telegram capability requires cacheDir.");
  if (typeof makeClient !== "function") throw new TypeError("telegram capability requires makeClient.");
  const vars = secrets && typeof secrets === "object" ? secrets : {};
  const pick = (key) => String(vars[key] || env[key] || "").trim();
  const apiId = Number(pick("TELEGRAM_API_ID"));
  const apiHash = pick("TELEGRAM_API_HASH");
  const storedPath = sessionPath(cacheDir);
  const externalSession = pick("TELEGRAM_SESSION");
  const storedSession = fs.existsSync(storedPath) ? fs.readFileSync(storedPath, "utf8").trim() : "";
  const initialSession = externalSession || storedSession;
  const configured = Number.isSafeInteger(apiId) && apiId > 0 && Boolean(apiHash);
  let client = null;
  let pending = null;
  const owner = {};

  function releaseSession() {
    if (ACTIVE_SESSIONS.get(initialSession) === owner)
      ACTIVE_SESSIONS.delete(initialSession);
  }

  function status() {
    return {
      configured,
      sessionAvailable: Boolean(initialSession || (client && client.session?.save())),
      connected: Boolean(client),
      sessionSource: externalSession ? "secrets" : storedSession ? "cache" : "none",
    };
  }

  async function connectedClient() {
    if (!configured) throw error("TELEGRAM_CONFIG_REQUIRED", "Set TELEGRAM_API_ID and TELEGRAM_API_HASH in secrets.env.");
    if (!initialSession) throw error("TELEGRAM_LOGIN_REQUIRED", "Run node host-elevated/telegram/login.mjs to log in interactively, then reload the capability.");
    if (client) return client;
    if (!pending) {
      pending = (async () => {
        if (ACTIVE_SESSIONS.has(initialSession))
          throw error("TELEGRAM_SESSION_IN_USE", "Another Telegram capability is already connected with this session. Disconnect it before opening a new client.");
        ACTIVE_SESSIONS.set(initialSession, owner);
        let candidate;
        try {
          candidate = await makeClient({ apiId, apiHash, session: initialSession });
          await candidate.connect();
          if (typeof candidate.isUserAuthorized === "function" && !(await candidate.isUserAuthorized()))
            throw error("TELEGRAM_SESSION_EXPIRED", "Telegram session expired. Run the login CLI again.");
          client = candidate;
          return candidate;
        } catch (cause) {
          await candidate?.disconnect?.().catch(() => {});
          releaseSession();
          throw cause;
        }
      })().finally(() => { pending = null; });
    }
    return pending;
  }

  // Keep the current session key after Telegram changes a data center.
  function persist() {
    if (!client || externalSession) return;
    const value = client.session?.save?.();
    if (!value || value === storedSession) return;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(storedPath, value + "\n", { mode: 0o600 });
  }

  async function collect(entity, options) {
    const c = await connectedClient();
    const messages = [];
    for await (const message of c.iterMessages(entity, options)) {
      if (message) messages.push(normalized(message, entity));
    }
    persist();
    return { count: messages.length, messages };
  }

  function normalizeChat(chat) {
    if (typeof chat === "string" && chat.trim()) return chat.trim();
    if (Number.isSafeInteger(chat) && chat > 0) return chat;
    throw new TypeError("chat must be a Telegram @username, known ID, or entity name.");
  }

  function sent(message, chat) {
    const result = normalized(message);
    if (!result || !Number.isSafeInteger(result.id) || result.id <= 0)
      throw error("TELEGRAM_SEND_UNCONFIRMED", "Telegram did not return a sent message ID; check history before retrying.");
    if (!result.chatId) result.chatId = String(chat);
    return result;
  }

  async function sendMessage(chat, text, opts = {}) {
    const entity = normalizeChat(chat);
    const payload = { message: textOf(text), ...sendOptions(opts) };
    const c = await connectedClient();
    const result = sent(await c.sendMessage(entity, payload), entity);
    persist();
    return result;
  }

  return Object.freeze({
    status,
    async dialogs({ limit = 50 } = {}) {
      const c = await connectedClient();
      const rows = await c.getDialogs({ limit: limitOf(limit, 50) });
      persist();
      return {
        count: rows.length,
        dialogs: rows.map((item) => ({
          id: peerId(item.id),
          title: item.name || item.title || item.entity?.title || null,
          username: item.entity?.username || null,
          isChannel: Boolean(item.isChannel),
          isGroup: Boolean(item.isGroup),
          unreadCount: item.unreadCount ?? null,
        })),
      };
    },
    search(query, { chat, limit = 30, before, offsetId, fromUser } = {}) {
      if (typeof query !== "string" || !query.trim())
        throw new TypeError("search query must be a non-empty string.");
      return collect(chat === undefined ? undefined : normalizeChat(chat), {
        search: query.trim(),
        limit: limitOf(limit),
        offsetDate: dateBefore(before),
        offsetId: intOrUndefined(offsetId, "offsetId"),
        ...(fromUser ? { fromUser } : {}),
      }).then((result) => ({ query: query.trim(), chat: chat ?? null, ...result }));
    },
    history(chat, { limit = 30, offsetId, before } = {}) {
      return collect(normalizeChat(chat), {
        limit: limitOf(limit),
        offsetId: intOrUndefined(offsetId, "offsetId"),
        offsetDate: dateBefore(before),
      });
    },
    async getMessages(chat, ids) {
      const entity = normalizeChat(chat);
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 ||
          !ids.every((id) => Number.isSafeInteger(id) && id > 0))
        throw new TypeError("ids must be an array of 1–100 positive message IDs.");
      const c = await connectedClient();
      const messages = await c.getMessages(entity, { ids });
      persist();
      return { count: messages.filter(Boolean).length, messages: messages.map((m) => normalized(m, entity)) };
    },
    sendMessage,
    async replyMessage(chat, replyToId, text, opts = {}) {
      return sendMessage(chat, text, { ...opts, replyToId: messageId(replyToId, "replyToId") });
    },
    async editMessage(chat, id, text, opts = {}) {
      const entity = normalizeChat(chat);
      const payload = {
        message: messageId(id), text: textOf(text),
        ...sendOptions({ parseMode: opts.parseMode, linkPreview: opts.linkPreview }),
      };
      const c = await connectedClient();
      const result = sent(await c.editMessage(entity, payload), entity);
      persist();
      return result;
    },
    async deleteMessage(chat, id, { revoke = true } = {}) {
      const entity = normalizeChat(chat);
      const target = messageId(id);
      const c = await connectedClient();
      const affected = await c.deleteMessages(entity, [target], { revoke });
      persist();
      return { chatId: String(entity), messageId: target, deleted: true, affectedCount: affected?.length ?? null };
    },
    async sendFile(chat, filePath, opts = {}) {
      const entity = normalizeChat(chat);
      if (typeof filePath !== "string" || !filePath.trim() || !fs.statSync(filePath, { throwIfNoEntry: false })?.isFile())
        throw new TypeError("filePath must point to an existing local file.");
      const c = await connectedClient();
      const result = sent(await c.sendFile(entity, {
        file: filePath,
        ...(opts.caption == null ? {} : { caption: String(opts.caption) }),
        ...(opts.forceDocument == null ? {} : { forceDocument: Boolean(opts.forceDocument) }),
        ...sendOptions(opts),
      }), entity);
      persist();
      return result;
    },
    async disconnect() {
      if (pending) await pending;
      if (client) {
        try {
          persist();
          await client.disconnect();
        } finally {
          client = null;
          releaseSession();
        }
      }
      return { disconnected: true };
    },
  });
}
