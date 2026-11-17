import { listHostEnvironments } from "../environments.mjs";
import { createHostLinkFileOps } from "../link-files.mjs";
import { cachedProfileHelperExists, injectCachedProfileHelper, profileHelperRepairError } from "../profile-helper-inject.mjs";
import { adapterProfileDriver, executeDirectProfileRaw, normalizeDynamicProfile } from "./adapter.mjs";

// The HostLink driver: machines and interactive worlds connected through
// HostLink become process-wide profiles while their connection lasts. Each is
// an adapter profile that also follows reconnections, injects a cached helper
// into interactive worlds once per connection, and may serve files over its
// own shell.

const connectedProfiles = new Map();

const connectedProfileHelperInjections = new Map();

export function attachConnectedProfile(name, adapter, metadata = {}, { isFlowProfile = () => false } = {}) {
  const profile = normalizeDynamicProfile(name, adapter);
  if (listHostEnvironments().some((item) => item.on === profile.on)) {
    throw new Error(`profile ${JSON.stringify(profile.on)} is built in and cannot be replaced by HostLink`);
  }
  if (isFlowProfile(profile.on)) {
    throw new Error(`profile ${JSON.stringify(profile.on)} is already registered by a Host flow`);
  }
  const fileOps = metadata.fileOps && typeof metadata.fileOps === "object" ? metadata.fileOps : null;
  const providesFiles = Boolean(fileOps) || metadata.files === true || (metadata.files == null && String(metadata.shell || "").trim() !== "");
  const connected = Object.freeze({
    ...profile,
    capabilities: Object.freeze([
      ...profile.capabilities,
      ...(fileOps ? ["read", "readBytes", "write", "writeBytes", "replace", "patch"] : providesFiles ? ["write", "replace", "patch"] : []),
    ]),
    connected: true,
    connectionId: String(metadata.connectionId || ""),
    shell: String(metadata.shell || ""),
    language: String(metadata.language || ""),
    kind: String(metadata.kind || "execution"),
    fileOps,
    transfers: typeof metadata.transfers === "function" ? metadata.transfers : null,
    description: metadata.description == null ? profile.description : String(metadata.description),
  });
  connectedProfiles.set(profile.on, connected);
  return {
    on: connected.on,
    connected: true,
    description: connected.description,
    capabilities: [...connected.capabilities],
    shell: connected.shell,
    language: connected.language,
    kind: connected.kind,
  };
}

export function detachConnectedProfile(name, connectionId = "") {
  const on = String(name ?? "").trim().toLowerCase();
  const current = connectedProfiles.get(on);
  if (!current) return { on, removed: false };
  const expected = String(connectionId || "");
  if (expected && current.connectionId !== expected) return { on, removed: false };
  connectedProfiles.delete(on);
  connectedProfileHelperInjections.delete(connectedHelperInjectionKey(current));
  return { on, removed: true };
}

export function listConnectedProfiles() {
  return [...connectedProfiles.values()].map(connectedProfileInfo);
}

function connectedProfileInfo(profile) {
  const transfers = profile.transfers?.() ?? [];
  return {
    on: profile.on,
    dynamic: false,
    connected: true,
    description: profile.description,
    capabilities: [...profile.capabilities],
    shell: profile.shell,
    language: profile.language,
    kind: profile.kind,
    ...(transfers.length ? { transfers } : {}),
  };
}

function formatBytes(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(0, Math.round(bytes / 1024))} KB`;
}

/**
 * A one-sentence note naming HostLink file transfers still moving, or "". An
 * apply deadline abandons the caller but never cancels these transfers, so the
 * deadline error uses this to say they are still running.
 */
export function describeActiveHostLinkTransfers() {
  const rows = [...connectedProfiles.values()].flatMap((profile) =>
    (profile.transfers?.() ?? []).map((transfer) => {
      const progress = transfer.totalBytes == null
        ? formatBytes(transfer.bytes)
        : `${formatBytes(transfer.bytes)}/${formatBytes(transfer.totalBytes)}`;
      return `${profile.on} ${transfer.direction} ${transfer.path} (${progress})`;
    }));
  if (!rows.length) return "";
  return `HostLink file transfers are still in progress and were not cancelled: ${rows.join("; ")}. Check host.profiles.get(name).transfers before retrying the same path.`;
}

// An open console on a HostLink profile always talks to the connection that
// currently owns the name, so a reconnect does not strand it.
function currentConnectedTarget(target) {
  const current = connectedProfiles.get(target.on);
  if (!current) throw new Error(`connected profile ${JSON.stringify(target.on)} is currently offline.`);
  if (!current.adapter?.execute) {
    throw new Error(`connected profile ${JSON.stringify(target.on)} no longer exposes interactive execution.`);
  }
  return { ...current, cwd: target.cwd || "" };
}

// A HostLink machine: an adapter whose files may be served over its own shell.
function connectedProfileDriver(profile) {
  const base = adapterProfileDriver(profile, { resolveCurrent: currentConnectedTarget, prepareExecute: ensureConnectedProfileHelper });
  return Object.freeze({
    ...base,
    info: connectedProfileInfo(profile),
    files({ execute } = {}) {
      if (!base.capabilities.has("write") || !base.capabilities.has("patch")) return null;
      return createHostLinkFileOps({ shell: profile.shell, fileOps: profile.fileOps, execute });
    },
    ...(base.inject
      ? {
          async inject(options) {
            const injected = await base.inject(options);
            connectedProfileHelperInjections.set(connectedHelperInjectionKey(profile), Promise.resolve(injected));
            return injected;
          },
        }
      : {}),
  });
}

function connectedHelperInjectionKey(profile) {
  return `${profile.on}::${profile.connectionId || "connected"}`;
}

async function ensureConnectedProfileHelper(profile) {
  if (!profile?.connected || profile.kind !== "interactive" || typeof profile.adapter?.execute !== "function") return null;
  if (!cachedProfileHelperExists(profile.on)) return null;
  const key = connectedHelperInjectionKey(profile);
  const existing = connectedProfileHelperInjections.get(key);
  if (existing) return existing;
  const pending = injectCachedProfileHelper(
    profile.on,
    {},
    (source) => executeDirectProfileRaw(profile, source, {}, `profile-helper:${profile.on}`),
  ).catch((cause) => {
    connectedProfileHelperInjections.delete(key);
    throw profileHelperRepairError(profile.on, {}, cause);
  });
  connectedProfileHelperInjections.set(key, pending);
  return pending;
}

/** The driver for a connected HostLink profile, or null when none owns the name. */
export function hostLinkProfileDriver(on) {
  const profile = connectedProfiles.get(on);
  return profile ? connectedProfileDriver(profile) : null;
}

export function hostLinkProfileNames() {
  return [...connectedProfiles.keys()];
}
