import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR =
  process.env.HOST_CLAUDE_CHANNEL_REGISTRY_DIR ||
  fileURLToPath(new URL("../.cache/claude-channel/", import.meta.url));

const CHANNEL_ID_RE = /^cc_[A-Za-z0-9_-]{12,64}$/;

function claudeSessionKey(sessionId) {
  const value = String(sessionId || "").trim();
  if (!value) throw new TypeError("Claude session id is required.");
  return crypto.createHash("sha256").update(`claude-session:${value}`).digest("base64url");
}

export function newClaudeChannelId() {
  return `cc_${crypto.randomBytes(12).toString("base64url")}`;
}

export function claudeChannelIdForSession(sessionId) {
  return `cc_${claudeSessionKey(sessionId).slice(0, 24)}`;
}

function claudePairingMarkerPath(sessionId, { registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR } = {}) {
  return path.join(path.resolve(registryDir), ".paired", `${claudeSessionKey(sessionId)}.json`);
}

export function hasClaudeChannelPairingSent(sessionId, { registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR } = {}) {
  try {
    return fs.statSync(claudePairingMarkerPath(sessionId, { registryDir })).isFile();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function markClaudeChannelPairingSent(sessionId, { registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR } = {}) {
  const file = claudePairingMarkerPath(sessionId, { registryDir });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = { sessionKey: claudeSessionKey(sessionId), sentAt: Date.now() };
  fs.writeFileSync(file, `${JSON.stringify(payload)}\n`, "utf8");
  return Object.freeze({ ...payload, file });
}

export function normalizeClaudeChannelId(value) {
  const id = String(value || "").trim();
  if (!CHANNEL_ID_RE.test(id)) throw new TypeError("Claude channel id is invalid.");
  return id;
}

export function claudeChannelRegistrationPath(channelId, { registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR } = {}) {
  return path.join(path.resolve(registryDir), `${normalizeClaudeChannelId(channelId)}.json`);
}

export function writeClaudeChannelRegistration(registration, { registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR } = {}) {
  const channelId = normalizeClaudeChannelId(registration?.channelId);
  const host = String(registration?.host || "127.0.0.1");
  const port = Number(registration?.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new TypeError("Claude channel registration requires a valid port.");
  const payload = {
    channelId,
    pid: Number(registration?.pid) || process.pid,
    host,
    port,
    startedAt: Number(registration?.startedAt) || Date.now(),
  };
  fs.mkdirSync(registryDir, { recursive: true });
  const file = claudeChannelRegistrationPath(channelId, { registryDir });
  fs.writeFileSync(file, `${JSON.stringify(payload)}\n`, "utf8");
  return Object.freeze({ ...payload, file });
}

export function readClaudeChannelRegistration(channelId, { registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR } = {}) {
  const id = normalizeClaudeChannelId(channelId);
  const file = claudeChannelRegistrationPath(id, { registryDir });
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (parsed?.channelId !== id || !Number.isInteger(Number(parsed?.port)) || Number(parsed.port) <= 0) return null;
  return Object.freeze({
    channelId: id,
    pid: Number(parsed.pid) || null,
    host: String(parsed.host || "127.0.0.1"),
    port: Number(parsed.port),
    startedAt: Number(parsed.startedAt) || null,
    file,
  });
}

export function removeClaudeChannelRegistration(
  channelId,
  { registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR, expectedPid = null } = {},
) {
  const file = claudeChannelRegistrationPath(channelId, { registryDir });
  if (expectedPid != null) {
    const registration = readClaudeChannelRegistration(channelId, { registryDir });
    if (!registration || registration.pid !== Number(expectedPid)) return false;
  }
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export async function sendClaudeChannelWake(channelId, { flowId = null, registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR } = {}) {
  const registration = readClaudeChannelRegistration(channelId, { registryDir });
  if (!registration) {
    const error = new Error(`Claude channel ${JSON.stringify(String(channelId || ""))} is not registered.`);
    error.code = "CLAUDE_CHANNEL_UNAVAILABLE";
    throw error;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch(`http://${registration.host}:${registration.port}/v1/wake`, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flowId: flowId == null ? null : String(flowId) }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload?.error || `Claude channel wake failed with HTTP ${response.status}.`);
      error.code = "CLAUDE_CHANNEL_WAKE_FAILED";
      throw error;
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}
