import { createHostApi } from "./runtime.mjs";
import { loadElevatedCapability } from "./elevated.mjs";
import { selfBindingStore } from "./self-binding-store.mjs";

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
