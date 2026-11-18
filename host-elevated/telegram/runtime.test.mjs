import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
      return [{ id: opts.ids[0], date: 1700000000, message: "one" }, undefined];
    },
    async getDialogs(opts) {
      calls.push({ op: "dialogs", opts });
      return [{ id: -100777, name: "Demo", entity: { username: "demo_channel" }, isChannel: true }];
    },
  };
  const capability = createTelegramCapability({
    secrets: { TELEGRAM_API_ID: apiId, TELEGRAM_API_HASH: apiHash, TELEGRAM_SESSION: session },
    env: {},
    cacheDir,
    makeClient: async (args) => { calls.push({ op: "factory", ...args }); return fake; },
  });
  return { capability, calls, stats: () => ({ connectCount, disconnectCount }) };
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
