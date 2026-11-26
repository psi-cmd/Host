import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { selfBindingStore } from "./self-binding-store.mjs";
import { restoreSelfBindingsAtStartup } from "./self-startup.mjs";

test("startup restores only current provider for each Host Self, preserving flow id", async () => {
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
        return { self: (args) => { calls.push({ method: "self", provider, flowId: host.id, args }); } };
      },
      onError: (_, error) => { throw error; },
    });
    assert.deepEqual(restored, { restored: ["h-claude-owner", "h-chatgpt-owner"], failed: [] });
    assert.deepEqual(calls, [
      { provider: "claude", flowId: "h-claude-owner" },
      { method: "self", provider: "claude", flowId: "h-claude-owner", args: { channelId: "cc_live" } },
      { provider: "chatgpt", flowId: "h-chatgpt-owner" },
      { method: "self", provider: "chatgpt", flowId: "h-chatgpt-owner", args: undefined },
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
