import fs from "node:fs";
import path from "node:path";
import { createHostApi } from "./runtime.mjs";
import { loadElevatedCapability, elevatedCapabilityCacheDir } from "./elevated.mjs";
import { selfBindingStore } from "./self-binding-store.mjs";

// One-way migration from pre-Host ownership records. Never override a Host
// owner: a disabled old ChatGPT self.json is not a claim to an active flow.
export function migrateLegacyChatGPTSelfBindings({
  store = selfBindingStore(),
  cacheDir = elevatedCapabilityCacheDir("chatgpt"),
} = {}) {
  const dir = path.join(cacheDir, "conversations");
  if (!fs.existsSync(dir)) return 0;
  let senders = {};
  const subscriptionsFile = path.join(cacheDir, "active-receive.json");
  if (fs.existsSync(subscriptionsFile)) senders = JSON.parse(fs.readFileSync(subscriptionsFile, "utf8")).receivers || {};
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(entry.name)) continue;
    if (store.get(entry.name)) continue;
    const file = path.join(dir, entry.name, "self.json");
    if (!fs.existsSync(file)) continue;
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!record?.conversationId) continue;
    store.set(entry.name, {
      provider: "chatgpt",
      target: { conversationId: record.conversationId, groupId: record.groupId || null },
      senders: senders[entry.name]?.senders || [],
    });
    count++;
  }
  return count;
}

// Mail authority belongs to the Host Self. Rebuild the provider's *callback*
// after restart, using the durable per-flow owner and target. The flow id and
// sender allowlist never change when an agent moves between providers.
export async function restoreSelfBindingsAtStartup({
  store = selfBindingStore(),
  load = loadElevatedCapability,
  hostFor = createHostApi,
  onError = (flowId, error) => console.error(`[host] Could not restore Self ${flowId}:`, error),
} = {}) {
  const result = { restored: [], failed: [] };
  for (const [flowId, saved] of Object.entries(store.all())) {
    try {
      if (saved?.provider === "claude") {
        const channelId = saved?.target?.channelId;
        if (!channelId) throw new Error("Missing persisted Claude channel id.");
        const claude = await load("claude", hostFor(flowId));
        claude.self({ channelId });
      } else if (saved?.provider === "chatgpt") {
        if (!saved?.senders?.length) continue;
        // A non-Self ChatGPT child is restored independently from the
        // ChatGPT activeReceive store, not promoted to Host Self here.
        const gpt = await load("chatgpt", hostFor(flowId));
        gpt.self();
      } else {
        throw new Error("Unsupported persisted Self provider.");
      }
      result.restored.push(flowId);
    } catch (error) {
      result.failed.push(flowId);
      onError(flowId, error);
    }
  }
  return result;
}
