import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { operatorPath } from "../../shared/operator-root.mjs";
import { bearerToken, createLocalTokenVerifier, localTokenFile } from "../../shared/local-token.mjs";

// Who may register a HostLink profile.
//
// - A connection that presents the local token (shared/local-token.mjs), in
//   the hello's localToken or as a bearer token on its request, comes from this
//   account on this machine and needs nothing. Where it connects from does not
//   count: a tunnel on this machine delivers internet requests from 127.0.0.1.
// - HOST_LINK_PASSWORD set: every other hello carries that password.
// - Otherwise pairing (default): the remote shows a short code and waits; the
//   operator approves the code on this machine (host.link.approve, or
//   `npm run host:approve <code>`), and the remote receives a device key that
//   lets it reconnect under the same profile name without a new code.
// - HOST_LINK_PAIRING=false without a password: open, as before (warned at start).
//
// The code is shown only on the remote. It is never logged here: carrying it
// from the remote's screen is what proves the connection is the machine in
// front of the person approving it.

export const PAIRING_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 16;
const FAILED_PASSWORD_DELAY_MS = 1000;

export class HostLinkAuthError extends Error {
  constructor(message, { reason = "unauthorized" } = {}) {
    super(message);
    this.name = "HostLinkAuthError";
    this.reason = reason;
  }
}

export function hostLinkAuthMode(env = process.env) {
  if (String(env.HOST_LINK_PASSWORD ?? "")) return "password";
  return String(env.HOST_LINK_PAIRING ?? "").trim().toLowerCase() === "false" ? "open" : "pairing";
}

export function normalizePairingCode(value) {
  return String(value ?? "").toUpperCase().replace(/[\s-]/g, "");
}

function newPairingCode(taken) {
  for (;;) {
    let code = "";
    for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) code += PAIRING_CODE_ALPHABET[crypto.randomInt(PAIRING_CODE_ALPHABET.length)];
    if (!taken.has(code)) return code;
  }
}

const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();

function sameSecret(a, b) {
  const left = digest(a);
  const right = digest(b);
  return crypto.timingSafeEqual(left, right);
}

function readDevices(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value.devices === "object" && value.devices ? value.devices : {};
  } catch {
    return {};
  }
}

function writeDevices(file, devices) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ version: 1, devices }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function createHostLinkAuth({
  env = process.env,
  deviceFile = env.HOST_LINK_DEVICE_FILE || operatorPath(".cache", "hostlink-devices.json"),
  pairingTtlMs = PAIRING_TTL_MS,
  failedPasswordDelayMs = FAILED_PASSWORD_DELAY_MS,
  localToken = createLocalTokenVerifier(localTokenFile()),
} = {}) {
  const mode = hostLinkAuthMode(env);
  const isLocal = (req, params) => localToken.matches(bearerToken(req)) || localToken.matches(params?.localToken);
  const password = String(env.HOST_LINK_PASSWORD ?? "");
  const pending = new Map();
  const byTicket = new Map();

  const dropPending = (entry, error) => {
    if (pending.get(entry.code) !== entry) return;
    pending.delete(entry.code);
    byTicket.delete(entry.ticket);
    clearTimeout(entry.timer);
    if (error) entry.reject(error);
  };

  const issueDeviceKey = (name) => {
    const key = crypto.randomBytes(32).toString("base64url");
    const devices = readDevices(deviceFile);
    devices[name] = { digest: digest(key).toString("hex"), issuedAt: new Date().toISOString() };
    writeDevices(deviceFile, devices);
    return key;
  };

  const deviceKeyMatches = (name, key) => {
    if (!key) return false;
    const stored = readDevices(deviceFile)[name];
    if (!stored?.digest) return false;
    const expected = Buffer.from(String(stored.digest), "hex");
    const actual = digest(key);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  };

  const startPairing = (name, { remote = "", transport = "ws" } = {}) => {
    for (const entry of pending.values()) {
      if (entry.name === name) dropPending(entry, new HostLinkAuthError(`a newer pairing request for ${name} replaced this one`, { reason: "replaced" }));
    }
    if (pending.size >= MAX_PENDING) {
      throw new HostLinkAuthError("too many HostLink pairing requests are waiting; try again later", { reason: "busy" });
    }
    const code = newPairingCode(pending);
    const entry = { code, ticket: crypto.randomBytes(18).toString("base64url"), name, remote, transport, createdAt: Date.now(), approved: null };
    entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    entry.promise.catch(() => {});
    entry.timer = setTimeout(() => dropPending(entry, new HostLinkAuthError("HostLink pairing code expired", { reason: "expired" })), pairingTtlMs);
    entry.timer.unref?.();
    pending.set(code, entry);
    byTicket.set(entry.ticket, entry);
    return entry;
  };

  return {
    mode,

    /** True when the request, or its hello params, carry the local token. */
    isLocal,

    /**
     * Decide a WebSocket hello. Resolves to { deviceKey } (deviceKey only when
     * a pairing was just approved) or rejects with HostLinkAuthError.
     * `onPairing({ code, expiresInSec })` is called when the remote must show a
     * code; `signal` aborts a waiting pairing when the socket closes.
     */
    async authorizeHello({ params = {}, req, onPairing = () => {}, signal } = {}) {
      const name = String(params.profile || "").trim().toLowerCase();
      if (mode === "open" || isLocal(req, params)) return {};
      if (mode === "password") {
        if (password && sameSecret(String(params.password ?? ""), password)) return {};
        await new Promise((resolve) => setTimeout(resolve, failedPasswordDelayMs));
        throw new HostLinkAuthError("HostLink password is wrong or missing", { reason: "password" });
      }
      if (deviceKeyMatches(name, params.deviceKey)) return {};
      const entry = startPairing(name, { remote: String(req?.headers?.["x-forwarded-for"] ?? "").split(",")[0].trim() });
      signal?.addEventListener("abort", () => dropPending(entry, new HostLinkAuthError("connection closed while pairing", { reason: "closed" })), { once: true });
      onPairing({ code: entry.code, expiresInSec: Math.round(pairingTtlMs / 1000) });
      return entry.promise;
    },

    /**
     * Decide an HTTP hello, which cannot wait for approval: the first call
     * answers { pairing: { code, ticket } } and the remote repeats the hello
     * with that ticket until it is approved ({ deviceKey }).
     */
    authorizeHttpHello({ params = {}, req } = {}) {
      const name = String(params.profile || "").trim().toLowerCase();
      if (mode === "open" || isLocal(req, params)) return {};
      if (mode === "password") {
        if (password && sameSecret(String(params.password ?? ""), password)) return {};
        throw new HostLinkAuthError("HostLink password is wrong or missing", { reason: "password" });
      }
      if (deviceKeyMatches(name, params.deviceKey)) return {};
      const ticketEntry = params.pairingTicket ? byTicket.get(String(params.pairingTicket)) : null;
      if (ticketEntry && ticketEntry.name === name) {
        if (ticketEntry.approved) {
          dropPending(ticketEntry);
          return { deviceKey: ticketEntry.approved.deviceKey };
        }
        return { pairing: { code: ticketEntry.code, ticket: ticketEntry.ticket, expiresInSec: Math.max(0, Math.round((ticketEntry.createdAt + pairingTtlMs - Date.now()) / 1000)) } };
      }
      const entry = startPairing(name, { remote: String(req?.headers?.["x-forwarded-for"] ?? "").split(",")[0].trim(), transport: "http" });
      return { pairing: { code: entry.code, ticket: entry.ticket, expiresInSec: Math.round(pairingTtlMs / 1000) } };
    },

    /** Approve a code read from the remote's screen. Returns the profile name. */
    approve(code) {
      const entry = pending.get(normalizePairingCode(code));
      if (!entry) throw new HostLinkAuthError("no HostLink connection is waiting with that code", { reason: "unknown-code" });
      const deviceKey = issueDeviceKey(entry.name);
      entry.approved = { deviceKey };
      entry.resolve({ deviceKey });
      if (entry.transport === "ws") {
        dropPending(entry);
      } else {
        // An HTTP remote collects its key on its next hello.
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => dropPending(entry), pairingTtlMs);
        entry.timer.unref?.();
      }
      return { name: entry.name };
    },

    /** Waiting connections, without their codes. */
    pending() {
      return [...pending.values()].filter((entry) => !entry.approved).map(({ name, remote, createdAt }) => ({
        name,
        remote,
        waitingSec: Math.round((Date.now() - createdAt) / 1000),
      }));
    },

    /** Profile names holding a device key, with when it was issued. */
    devices() {
      return Object.entries(readDevices(deviceFile)).map(([name, value]) => ({ name, issuedAt: value?.issuedAt ?? "" }));
    },

    /** Remove a profile's device key; its next connection pairs again. */
    forget(name) {
      const devices = readDevices(deviceFile);
      const key = String(name ?? "").trim().toLowerCase();
      if (!(key in devices)) return false;
      delete devices[key];
      writeDevices(deviceFile, devices);
      return true;
    },

    close() {
      for (const entry of [...pending.values()]) dropPending(entry, new HostLinkAuthError("HostLink server closed", { reason: "closed" }));
    },
  };
}

// The running sidecar's auth, for host.link.* in the same process.
let activeAuth = null;
export function setActiveHostLinkAuth(auth) {
  activeAuth = auth;
}
export function activeHostLinkAuth() {
  return activeAuth;
}
