import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { operatorPath } from "./operator-root.mjs";

// The local token is how a client on this machine proves it runs as the
// account that runs Host: it can read a file only that account can read.
// The gateway accepts it as a bearer token for every mount, and HostLink
// accepts it in place of pairing or a password. Nothing is trusted for the
// address a request comes from, because a tunnel or reverse proxy on this
// machine delivers internet requests from 127.0.0.1 too.
//
// The file is created once and kept, so configuration written with it keeps
// working across restarts. `npm run host:token -- local --rotate` replaces it.

export const LOCAL_TOKEN_PREFIX = "hostlocal_";
const TOKEN_RE = /^hostlocal_[A-Za-z0-9_-]{43}$/;
const DEFAULT_GATEWAY_PORT = 10820;

export function localTokenFile(env = process.env) {
  const raw = String(env.HOST_LOCAL_TOKEN_FILE ?? "").trim();
  return raw ? path.resolve(raw) : operatorPath("data", "local-token");
}

export function isLocalTokenFormat(value) {
  return TOKEN_RE.test(String(value ?? ""));
}

const newToken = () => LOCAL_TOKEN_PREFIX + crypto.randomBytes(32).toString("base64url");
const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();

/** The token in `file`, or null when the file does not exist. */
export function readLocalToken(file = localTokenFile()) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const token = text.trim();
  if (!isLocalTokenFormat(token)) {
    throw new Error(`${file} does not hold a Host local token. Replace it with: npm run host:token -- local --rotate`);
  }
  return token;
}

function writeTokenFile(file, token, flag) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${token}\n`, { flag, mode: 0o600 });
}

/** Read the token, creating the file first when it does not exist. */
export function ensureLocalToken(file = localTokenFile()) {
  const existing = readLocalToken(file);
  if (existing) return { token: existing, created: false };
  const token = newToken();
  try {
    writeTokenFile(file, token, "wx");
  } catch (error) {
    if (error?.code === "EEXIST") return { token: readLocalToken(file), created: false };
    throw error;
  }
  return { token, created: true };
}

/** Replace the token. Clients holding the old one are refused from then on. */
export function rotateLocalToken(file = localTokenFile()) {
  const token = newToken();
  const temporary = `${file}.${process.pid}.tmp`;
  writeTokenFile(temporary, token, "w");
  fs.renameSync(temporary, file);
  return token;
}

/**
 * Why another account on this machine might read the token file, or null.
 * POSIX: the file mode. Windows: files under the user's profile are closed to
 * other accounts by default; elsewhere that depends on the folder's ACL.
 */
export function localTokenExposure(file = localTokenFile(), { platform = process.platform, home = os.homedir() } = {}) {
  if (platform === "win32") {
    const relative = path.win32.relative(home, file);
    const inside = relative && !relative.startsWith("..") && !path.win32.isAbsolute(relative);
    return inside ? null : `${file} is outside your user profile (${home}), so other Windows accounts may be able to read it. Keep the operator root under your profile or set HOST_LOCAL_TOKEN_FILE to a path there.`;
  }
  const mode = fs.statSync(file).mode & 0o777;
  return mode & 0o077 ? `${file} can be read by other accounts (mode ${mode.toString(8)}). Run: chmod 600 ${file}` : null;
}

/**
 * Compare a presented token with the file. The file is read again when it
 * changes, so a rotation applies without a restart.
 */
export function createLocalTokenVerifier(file = localTokenFile()) {
  let cache = { key: null, digest: null };
  const current = () => {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      cache = { key: null, digest: null };
      return null;
    }
    const key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    if (key !== cache.key) {
      let token = null;
      try {
        token = readLocalToken(file);
      } catch {
        token = null;
      }
      cache = { key, digest: token ? digest(token) : null };
    }
    return cache.digest;
  };
  return {
    file,
    matches(candidate) {
      if (!isLocalTokenFormat(candidate)) return false;
      const expected = current();
      return Boolean(expected) && crypto.timingSafeEqual(digest(candidate), expected);
    },
  };
}

/** The bearer token of an HTTP request, or "". */
export function bearerToken(req) {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(String(req?.headers?.authorization ?? ""));
  return match ? match[1] : "";
}

/**
 * Where a client on this machine reaches the gateway: HOST_GATEWAY_URL, which
 * the gateway gives the Host it mounts, else PORT and HOST unless HOST is a wildcard.
 */
export function localGatewayOrigin(env = process.env) {
  const named = String(env.HOST_GATEWAY_URL ?? "").trim();
  if (named) return new URL(named).origin;
  const port = Number(String(env.PORT ?? "").trim() || DEFAULT_GATEWAY_PORT);
  const host = String(env.HOST ?? "").trim().replace(/^\[(.*)\]$/, "$1");
  const target = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${target.includes(":") ? `[${target}]` : target}:${port}`;
}
