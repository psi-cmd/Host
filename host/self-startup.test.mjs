import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { selfBindingStore } from "./self-binding-store.mjs";
import { restoreSelfBindingsAtStartup } from "./self-startup.mjs";

test("startup asks each persisted Self provider to restore itself, preserving flow id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-self-startup-"));
  try {
    const store = selfBindingStore(path.join(dir, "host-self.json"));
    store.set("h-claude-owner", { provider: "claude", target: { channelId: "cc_live" }, senders: ["h-parent"] });
    store.set("h-chatgpt-owner", { provider: "chatgpt", target: { conversationId: "conv" }, senders: ["h-parent"] });
    store.set("h-no-mail", { provider: "chatgpt", target: { conversationId: "conv-other" }, senders: [] });
    const calls = [];
    const restored = await restoreSelfBindingsAtStartup({
      store, hostFor: (id) => ({ id }),
      load: async (provider, host) => {
        calls.push({ provider, flowId: host.id });
        return { restoreSelf: (saved) => {
          calls.push({ method: "restoreSelf", provider, flowId: host.id, target: saved.target });
          return saved.senders.length > 0;
        } };
      },
      onError: (_, error) => { throw error; },
    });
    assert.deepEqual(restored, { restored: ["h-claude-owner", "h-chatgpt-owner"], failed: [] });
    assert.deepEqual(calls, [
      { provider: "claude", flowId: "h-claude-owner" },
      { method: "restoreSelf", provider: "claude", flowId: "h-claude-owner", target: { channelId: "cc_live" } },
      { provider: "chatgpt", flowId: "h-chatgpt-owner" },
      { method: "restoreSelf", provider: "chatgpt", flowId: "h-chatgpt-owner", target: { conversationId: "conv" } },
      { provider: "chatgpt", flowId: "h-no-mail" },
      { method: "restoreSelf", provider: "chatgpt", flowId: "h-no-mail", target: { conversationId: "conv-other" } },
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
