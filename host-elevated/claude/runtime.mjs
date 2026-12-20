import { processServices } from "#host/services.mjs";
import { readClaudeChannelRegistration, sendClaudeChannelWake } from "./channel-registry.mjs";

const ACTIVE_RECEIVE_KEY = "host.claude-active-receive.v1";
const FLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function normalizeFlowId(value) {
  const id = String(value || "").trim();
  if (!FLOW_ID_RE.test(id)) throw new TypeError("Claude activeReceive requires a valid Host flow id.");
  return id;
}

function states() {
  return processServices.map(ACTIVE_RECEIVE_KEY);
}

export function createClaudeCapability({ host, channelRegistry = null } = {}) {
  if (!host || typeof host !== "object") throw new TypeError("Claude elevated requires Host.");
  const flowId = normalizeFlowId(host.id);
  const resolveChannel = channelRegistry?.read || readClaudeChannelRegistration;
  const wakeChannel = channelRegistry?.wake || sendClaudeChannelWake;
  // Host Self identity and mail authority are provider-neutral. Claude holds
  // only its in-process channel callback; Host keeps the durable allowlist.
  function savedSenders() {
    return host?._selfSenders?.() || null;
  }

  function persist(senders) {
    host?._setSelfSenders?.(senders, { provider: "claude" });
  }

  function state() {
    return states().get(flowId) || null;
  }

  function ensureState() {
    let current = state();
    if (!current) {
      current = { flowId, channelId: null, senders: new Set(savedSenders() || []), listenerInstalled: false };
      states().set(flowId, current);
    }
    return current;
  }

  function installListener(current) {
    if (current.listenerInstalled) return;
    if (typeof host?.inbox?.onMail !== "function") throw new Error("Claude activeReceive requires host.inbox.onMail support.");
    host.inbox.onMail(async (signal) => {
      const latest = state();
      if (host?.self?.provider !== "claude") return;
      if (!latest?.channelId || !latest.senders.size) return;
      const arrived = Array.isArray(signal?.senders) ? signal.senders : [];
      if (!arrived.some((sender) => latest.senders.has(sender))) return;
      await wakeChannel(latest.channelId, { flowId });
    });
    current.listenerInstalled = true;
  }

  function activeReceiveAdd(flow) {
    if (host?.self?.provider && host.self.provider !== "claude") {
      throw new Error(`Claude Self is not the current provider for Host flow ${flowId}.`);
    }
    const sender = normalizeFlowId(flow);
    const current = ensureState();
    if (!current.channelId) {
      const error = new Error("Claude activeReceive requires claude.self({channelId}) first.");
      error.code = "CLAUDE_SELF_UNBOUND";
      throw error;
    }
    const before = current.senders.size;
    current.senders.add(sender);
    try {
      persist([...current.senders]);
      installListener(current);
    } catch (error) {
      if (current.senders.size !== before) current.senders.delete(sender);
      try { persist([...current.senders]); } catch {}
      throw error;
    }
    return Object.freeze({ added: current.senders.size !== before, flowId: sender, flows: Object.freeze([...current.senders]) });
  }

  function activeReceiveRemove(flow) {
    if (host?.self?.provider && host.self.provider !== "claude") {
      throw new Error(`Claude Self is not the current provider for Host flow ${flowId}.`);
    }
    const sender = normalizeFlowId(flow);
    const current = state();
    if (!current) return Object.freeze({ removed: false, flowId: sender, flows: Object.freeze([]) });
    if (!current.senders.has(sender)) return Object.freeze({ removed: false, flowId: sender, flows: Object.freeze([...current.senders]) });
    persist([...current.senders].filter((item) => item !== sender));
    const removed = current.senders.delete(sender);
    const flows = Object.freeze([...current.senders]);
    if (!current.senders.size && current.listenerInstalled) {
      host.inbox.onMail(null);
      current.listenerInstalled = false;
    }
    return Object.freeze({ removed, flowId: sender, flows });
  }

  const activeReceive = Object.freeze({
    add: activeReceiveAdd,
    remove: activeReceiveRemove,
    list() { return Object.freeze([...(state()?.senders || [])]); },
  });

  const selfFacade = Object.freeze({
    id: flowId,
    activeReceive,
    info() {
      const current = state();
      return Object.freeze({
        id: flowId,
        provider: "claude",
        channelId: current?.channelId || null,
        activeReceive: activeReceive.list(),
      });
    },
    toJSON() { return this.info(); },
  });

  function self(options = undefined) {
    if (typeof host?._bindSelf !== "function") throw new Error("Claude self requires Host self binding support.");
    const current = ensureState();
    const requested = options == null ? current.channelId : String(options?.channelId || "").trim();
    if (!requested) throw new TypeError("Claude self requires { channelId } on first binding.");
    const registration = resolveChannel(requested);
    if (!registration) {
      const error = new Error(`Claude channel ${JSON.stringify(requested)} is not registered. Start the local host-mail-channel and pair with the current channel ID (see docs/agent-setup/capabilities.md#claude).`);
      error.code = "CLAUDE_CHANNEL_UNAVAILABLE";
      throw error;
    }
    host._bindSelf({ provider: "claude", activeReceive,
      target: { channelId: registration.channelId || requested }, transfer: options?.channelId != null });
    current.channelId = registration.channelId || requested;
    const saved = savedSenders();
    if (saved) current.senders = new Set(saved);
    persist([...current.senders]);
    // Host may have retired an old provider callback during transfer.
    current.listenerInstalled = false;
    if (current.senders.size) installListener(current);
    return selfFacade;
  }

  return Object.freeze({
    self,
    // Host startup (meta.json "selfProvider"): rebind the persisted channel.
    restoreSelf(saved) {
      const channelId = saved?.target?.channelId;
      if (!channelId) throw new Error("Missing persisted Claude channel id.");
      self({ channelId });
      return true;
    },
    status() {
      const current = state();
      return Object.freeze({
        flowId,
        bound: host?.self?.provider === "claude",
        channelId: current?.channelId || null,
        channelAvailable: Boolean(current?.channelId && resolveChannel(current.channelId)),
        activeReceive: activeReceive.list(),
      });
    },
  });
}
