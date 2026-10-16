import path from "node:path";
import { hostCachePath } from "./cache-paths.mjs";
import { openDocument } from "./store.mjs";

const FLOW_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROVIDERS = new Set(["chatgpt", "claude"]);

// Host owns self provider, provider-specific wake target, and sender allowlist.
// Named ChatGPT conversations with no Self keep their own adapter subscriptions.
export function selfBindingStore(file = process.env.HOST_SELF_BINDINGS_FILE || hostCachePath("self-bindings.json")) {
  const doc = openDocument(path.resolve(file), { version: 1, mode: 0o600 });
  function all() {
    const saved = doc.read();
    if (!saved) return {};
    if (saved.version !== 1 || !saved.flows || typeof saved.flows !== "object" || Array.isArray(saved.flows)) {
      throw new Error("Invalid Host self bindings document.");
    }
    return saved.flows;
  }
  function get(flowId) {
    return all()[String(flowId)] || null;
  }
  function set(flowId, { provider, target = null, senders } = {}) {
    if (!FLOW_ID.test(String(flowId)) || !PROVIDERS.has(provider)) throw new TypeError("Invalid durable Host self binding.");
    if (target !== null && (typeof target !== "object" || Array.isArray(target))) throw new TypeError("Host self target must be an object or null.");
    if (senders !== undefined && (!Array.isArray(senders) || senders.some((sender) => !FLOW_ID.test(sender)))) {
      throw new TypeError("Invalid Host self mail senders.");
    }
    const current = get(flowId);
    const flows = { ...all(), [flowId]: {
      provider,
      target: target === null ? current?.provider === provider ? current.target || null : null : target,
      senders: [...new Set(senders ?? current?.senders ?? [])],
    } };
    doc.write({ flows });
    return flows[flowId];
  }
  function setSenders(flowId, senders) {
    const current = get(flowId);
    if (!current) throw new Error(`Host Self is not bound for ${flowId}.`);
    return set(flowId, { provider: current.provider, target: current.target, senders });
  }
  return Object.freeze({ file: doc.file, get, all, set, setSenders });
}

export function readFlowSelfProvider(flowId) {
  return selfBindingStore().get(flowId)?.provider || null;
}
