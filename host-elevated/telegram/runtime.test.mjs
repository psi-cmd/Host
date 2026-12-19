import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createTelegramCapability } from "./runtime.mjs";

function setup(t, { session = "saved-session", apiId = "123456", apiHash = "test-hash" } = {}) {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "host-telegram-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const calls = [];
  let connectCount = 0;
  let disconnectCount = 0;
  let nextMessageId = 101;
  const fake = {
    session: { save: () => session },
    async connect() { connectCount++; },
    async disconnect() { disconnectCount++; },
    async isUserAuthorized() { return true; },
    async *iterMessages(chat, opts) {
      calls.push({ op: "iter", chat, opts });
      yield { id: 7, chatId: -100777, senderId: 21, date: 1700000000, message: "search result", chat: { className: "Channel", username: "demo_channel", title: "Demo" } };
      yield { id: 4, chatId: -100777, date: 1699999999, message: "older" };
    },
    async getMessages(chat, opts) {
      calls.push({ op: "get", chat, opts });
      if (opts.ids[0] === 99) return [{ id: 99, message: "", richMessage: { blocks: [
        { className: "PageBlockParagraph", text: { className: "TextConcat", texts: [{ className: "TextPlain", text: "Spend " }, { className: "TextBold", text: { className: "TextPlain", text: "limits" } }] } },
        { className: "PageBlockTable", rows: [{ cells: [{ text: { text: "item" } }, { text: { text: "USD" } }] }, { cells: [{ text: { text: "each member" } }, { text: { text: "5.00" } }] }] },
        { className: "PageBlockFooter", text: { text: "No daily refill" } },
      ] } }];
      return [{ id: opts.ids[0], date: 1700000000, message: "one" }, undefined];
    },
    async getDialogs(opts) {
      calls.push({ op: "dialogs", opts });
      return [{ id: -100777, name: "Demo", entity: { username: "demo_channel" }, isChannel: true }];
    },
    async sendMessage(chat, opts) {
      calls.push({ op: "send", chat, opts });
      return { id: nextMessageId++, chatId: -100777, date: 1700000010, message: opts.message, replyTo: { replyToMsgId: opts.replyTo } };
    },
    async editMessage(chat, opts) {
      calls.push({ op: "edit", chat, opts });
      return { id: opts.message, chatId: -100777, date: 1700000020, message: opts.text };
    },
    async deleteMessages(chat, ids, opts) {
      calls.push({ op: "delete", chat, ids, opts });
      return [{ pts: 1 }];
    },
    async sendFile(chat, opts) {
      calls.push({ op: "file", chat, opts });
      return { id: 105, chatId: -100777, date: 1700000030, message: opts.caption || "", media: { className: "MessageMediaDocument" } };
    },
  };
  const capability = createTelegramCapability({
    secrets: { TELEGRAM_API_ID: apiId, TELEGRAM_API_HASH: apiHash, TELEGRAM_SESSION: session },
    env: {},
    cacheDir,
    makeClient: async (args) => { calls.push({ op: "factory", ...args }); return fake; },
  });
  return { capability, calls, cacheDir, stats: () => ({ connectCount, disconnectCount }) };
}

test("global search returns normalized, bounded Telegram results and reuses its client", async (t) => {
  const { capability: tg, calls, stats } = setup(t);
  assert.deepEqual(tg.status(), { configured: true, sessionAvailable: true, connected: false, sessionSource: "secrets" });
  const first = await tg.search("Qwen", { limit: 15, before: "2026-11-01T00:00:00Z" });
  assert.equal(first.count, 2);
  assert.equal(first.messages[0].url, "https://t.me/demo_channel/7");
  assert.equal(first.messages[0].senderId, "21");
  assert.equal(first.messages[1].url, null);
  assert.equal(calls[1].chat, undefined);
  assert.equal(calls[1].opts.search, "Qwen");
  assert.equal(calls[1].opts.offsetDate, 1793491200);
  await tg.search("alpha", { chat: "@demo_channel", offsetId: 19 });
  assert.equal(calls[2].chat, "@demo_channel");
  assert.equal(calls[2].opts.offsetId, 19);
  assert.equal(stats().connectCount, 1);
  assert.equal(tg.status().connected, true);
  await tg.disconnect();
  assert.equal(stats().disconnectCount, 1);
});

test("history, exact ID retrieval, and dialogs retain normalized data", async (t) => {
  const { capability: tg, calls } = setup(t);
  const history = await tg.history("@demo_channel", { limit: 5, offsetId: 33 });
  assert.equal(history.count, 2);
  assert.equal(calls[1].opts.offsetId, 33);
  const messages = await tg.getMessages("@demo_channel", [7, 8]);
  assert.equal(messages.count, 1);
  assert.equal(messages.messages.length, 2);
  assert.equal(messages.messages[1], null);
  const dialogs = await tg.dialogs({ limit: 2 });
  assert.equal(dialogs.dialogs[0].username, "demo_channel");
  assert.equal(dialogs.dialogs[0].id, "-100777");
  await tg.disconnect();
});

test("config/login errors are actionable without network access", async (t) => {
  const a = setup(t, { apiId: "", apiHash: "", session: "" }).capability;
  assert.equal(a.status().configured, false);
  await assert.rejects(a.search("hello"), { code: "TELEGRAM_CONFIG_REQUIRED" });
  const b = setup(t, { session: "" }).capability;
  assert.equal(b.status().sessionAvailable, false);
  await assert.rejects(b.search("hello"), { code: "TELEGRAM_LOGIN_REQUIRED" });
  assert.throws(() => b.search(""), /non-empty/);
  assert.throws(() => b.search("x", { limit: 101 }), /limit/);
  await assert.rejects(b.getMessages("x", []), /ids/);
});

test("send, reply, edit, delete and file calls preserve message IDs and plain text", async (t) => {
  const { capability: tg, calls, cacheDir } = setup(t);
  const chat = "-100777";
  const first = await tg.sendMessage(chat, "literal **bold**", { silent: true, linkPreview: false });
  assert.equal(first.id, 101);
  assert.equal(first.chatId, "-100777");
  assert.equal(calls.at(-1).opts.message, "literal **bold**");
  assert.deepEqual(calls.at(-1).opts.formattingEntities, []);
  assert.equal(calls.at(-1).opts.silent, true);
  assert.equal(calls.at(-1).opts.linkPreview, false);

  const reply = await tg.replyMessage(chat, first.id, "reply", { parseMode: "md" });
  assert.equal(reply.replyToId, first.id);
  assert.equal(calls.at(-1).opts.replyTo, first.id);
  assert.equal(calls.at(-1).opts.parseMode, "md");
  assert.equal(calls.at(-1).opts.formattingEntities, undefined);

  const edited = await tg.editMessage(chat, first.id, "corrected");
  assert.equal(edited.text, "corrected");
  assert.equal(calls.at(-1).opts.message, first.id);
  assert.deepEqual(calls.at(-1).opts.formattingEntities, []);

  const filePath = path.join(cacheDir, "test.txt");
  writeFileSync(filePath, "hello");
  const uploaded = await tg.sendFile(chat, filePath, { caption: "test", forceDocument: true, replyToId: first.id });
  assert.equal(uploaded.id, 105);
  assert.equal(uploaded.mediaType, "MessageMediaDocument");
  assert.equal(calls.at(-1).opts.file, filePath);
  assert.equal(calls.at(-1).opts.replyTo, first.id);
  assert.equal(calls.at(-1).opts.forceDocument, true);

  for (const { id } of [uploaded, reply, first]) {
    const deleted = await tg.deleteMessage(chat, id, { revoke: false });
    assert.deepEqual(deleted, { chatId: chat, messageId: id, deleted: true, affectedCount: 1 });
    assert.deepEqual(calls.at(-1), { op: "delete", chat, ids: [id], opts: { revoke: false } });
  }
  assert.equal(tg.status().connected, true);
  await tg.disconnect();
});

test("write methods reject malformed input before sending", async (t) => {
  const { capability: tg, calls } = setup(t);
  await assert.rejects(tg.sendMessage("me", ""), /non-empty/);
  await assert.rejects(tg.replyMessage("me", -1, "hi"), /replyToId/);
  await assert.rejects(tg.editMessage("me", 0, "hi"), /messageId/);
  await assert.rejects(tg.deleteMessage("me", 0), /messageId/);
  await assert.rejects(tg.sendFile("me", "/not-a-real-file"), /existing local file/);
  assert.equal(calls.length, 0);
});

test("simultaneous clients cannot reuse the same StringSession", async (t) => {
  const session = "exclusive-test-session";
  const first = setup(t, { session });
  const second = setup(t, { session });
  await first.capability.history("me", { limit: 1 });
  await assert.rejects(second.capability.sendMessage("me", "before disconnect"), {
    code: "TELEGRAM_SESSION_IN_USE",
  });
  assert.equal(second.stats().connectCount, 0);
  await first.capability.disconnect();
  const sent = await second.capability.sendMessage("me", "after disconnect");
  assert.equal(sent.id, 101);
  await second.capability.disconnect();
});

test("rich-only Telegram messages expose text and tables", async (t) => {
  const tg = setup(t, {session: "rich-only-test-session"}).capability;
  const result = await tg.getMessages("me", [99]);
  assert.match(result.messages[0].text, /Spend limits/);
  assert.match(result.messages[0].text, /\| each member \| 5\.00 \|/);
  assert.match(result.messages[0].text, /No daily refill/);
  await tg.disconnect();
});
