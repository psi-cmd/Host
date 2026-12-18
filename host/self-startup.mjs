import { createHostApi } from "./runtime.mjs";
import { loadElevatedCapability } from "./elevated/loader.mjs";
import { selfBindingStore } from "./self-binding-store.mjs";

// Mail authority belongs to the Host Self. Rebuild the provider's *callback*
// after restart, using the durable per-flow owner and target. The flow id and
// sender allowlist never change when an agent moves between providers.
// Each provider capability decides from its own saved target how to restore;
// restoreSelf(saved) returning false means there was nothing to restore.
export async function restoreSelfBindingsAtStartup({
  store = selfBindingStore(),
  load = loadElevatedCapability,
  hostFor = createHostApi,
  onError = (flowId, error) => console.error(`[host] Could not restore Self ${flowId}:`, error),
} = {}) {
  const result = { restored: [], failed: [] };
  for (const [flowId, saved] of Object.entries(store.all())) {
    try {
      const provider = await load(saved.provider, hostFor(flowId));
      if (typeof provider?.restoreSelf !== "function") {
        throw new Error(`Self provider ${JSON.stringify(saved.provider)} has no restoreSelf().`);
      }
      if (await provider.restoreSelf(saved) === false) continue;
      result.restored.push(flowId);
    } catch (error) {
      result.failed.push(flowId);
      onError(flowId, error);
    }
  }
  return result;
}
