import assert from "node:assert/strict";
import test from "node:test";
import { createClaudeCapability } from "./runtime.mjs";

function fakeHost(id = "h-claude-parent") {
  let listener = null;
  const host = {
    id,
    self: { provider: null },
    inbox: {
      onMail(callback) {
        listener = callback;
        return callback === null ? { cancelled: true } : { armed: true };
      },
    },
    _bindSelf(binding) {
      if (host.self.provider && host.self.provider !== binding.provider) {
        const error = new Error("already bound");
        error.code = "HOST_SELF_ALREADY_BOUND";
        throw error;
      }
      host.self = { id: host.id, ...binding };
      return { id: host.id, provider: binding.provider, activeReceive: true };
    },
  };
  return { host, listener: () => listener };
}

function fakeRegistry() {
  const live = new Set(["cc_channel_AAAA", "cc_channel_BBBB"]);
  const wakes = [];
  return {
    wakes,
    api: {
      read(channelId) {
        return live.has(channelId) ? { channelId } : null;
      },
      async wake(channelId, event) {
        wakes.push({ channelId, ...event });
      },
    },
  };
}

test("Claude self pairs a channel, binds host.self and wakes only for subscribed senders", async () => {
  const { host, listener } = fakeHost();
  const registry = fakeRegistry();
  const claude = createClaudeCapability({ host, channelRegistry: registry.api });

  assert.throws(() => claude.self(), /requires \{ channelId \}/);
  const self = claude.self({ channelId: "cc_channel_AAAA" });
  assert.equal(host.self.provider, "claude");
  assert.equal(host.self.activeReceive, self.activeReceive);
  assert.equal(self.info().channelId, "cc_channel_AAAA");
  assert.deepEqual(self.activeReceive.add("h-child"), { added: true, flowId: "h-child", flows: ["h-child"] });
  assert.deepEqual(self.activeReceive.add("h-child"), { added: false, flowId: "h-child", flows: ["h-child"] });

  await listener()({ pending: 1, sequence: 1, senders: ["h-other"] });
  assert.deepEqual(registry.wakes, []);
  await listener()({ pending: 2, sequence: 2, senders: ["h-other", "h-child"] });
  assert.deepEqual(registry.wakes, [{ channelId: "cc_channel_AAAA", flowId: "h-claude-parent" }]);

  assert.deepEqual(self.activeReceive.remove("h-child"), { removed: true, flowId: "h-child", flows: [] });
  assert.equal(listener(), null);
});

test("Claude self re-pairs a resumed session without losing sender subscriptions", async () => {
  const { host, listener } = fakeHost("h-claude-resumed");
  const registry = fakeRegistry();
  const claude = createClaudeCapability({ host, channelRegistry: registry.api });
  const self = claude.self({ channelId: "cc_channel_AAAA" });
  self.activeReceive.add("h-child");

  assert.equal(claude.self(), self);
  assert.equal(claude.self({ channelId: "cc_channel_BBBB" }), self);
  assert.deepEqual(self.activeReceive.list(), ["h-child"]);
  assert.equal(self.info().channelId, "cc_channel_BBBB");
  await listener()({ pending: 1, sequence: 1, senders: ["h-child"] });
  assert.deepEqual(registry.wakes, [{ channelId: "cc_channel_BBBB", flowId: "h-claude-resumed" }]);
});

test("Claude self rejects an unavailable channel before binding host.self", () => {
  const { host } = fakeHost("h-claude-missing");
  const registry = fakeRegistry();
  const claude = createClaudeCapability({ host, channelRegistry: registry.api });
  assert.throws(
    () => claude.self({ channelId: "cc_missing_AAAA" }),
    (error) => error?.code === "CLAUDE_CHANNEL_UNAVAILABLE",
  );
  assert.equal(host.self.provider, null);
});
