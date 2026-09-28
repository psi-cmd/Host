import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveHostEnvironment, wslEnvironmentOn } from "./environments.mjs";
import { shSingleQuote } from "./shell-quote.mjs";
import { HostError } from "./errors.mjs";
import { applyChunksToText, parsePatch } from "./v4a.mjs";

export const DEFAULT_FILE_WSL_USER = process.env.MCP_WSL_USER || (process.platform === "win32" ? "psi-cmd" : process.env.USER || "psi-cmd");
export const MAX_FILE_CHARS = 8_000_000;

const WIN_DRIVE_RE = /^(?:\/\/\?\/|\\\\\?\\)?[A-Za-z]:[\\/]/;
const WIN_DRIVE_ONLY_RE = /^(?:\/\/\?\/|\\\\\?\\)?[A-Za-z]:[\\/]?$/;
const WSL_UNC_RE = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(?:\\(.*))?$/i;
const MNT_DRIVE_RE = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/;
const GIT_BASH_DRIVE_RE = /^\/([A-Za-z])(?:\/(.*))?$/;
const OTHER_UNC_RE = /^\\\\[^\\]/;

function fileError(message, code = "HOST_FILE_ERROR", details) {
  const error = new HostError(code, message, { details });
  error.name = "HostFileError";
  return error;
}

function normalizeSlashesForWin(text) {
  return String(text).replace(/\//g, "\\");
}

export function classifyHostPath(input) {
  const raw = String(input ?? "");
  if (!raw.trim()) throw fileError("path must be a non-empty string.");
  const text = raw.trim();
  const winText = normalizeSlashesForWin(text);
  if (WIN_DRIVE_RE.test(text) || WIN_DRIVE_ONLY_RE.test(text) || WIN_DRIVE_RE.test(winText) || WIN_DRIVE_ONLY_RE.test(winText)) {
    return "windows";
  }
  if (WSL_UNC_RE.test(winText)) return "wsl-unc";
  if (OTHER_UNC_RE.test(winText)) return "unc";
  if (MNT_DRIVE_RE.test(text)) return "mnt-drive";
  if (text === "~" || text.startsWith("~/")) return "home";
  if (text.startsWith("/")) return "posix";
  return "relative";
}

function windowsNative(drive, rest = "") {
  const tail = String(rest || "").replace(/[\\/]+/g, "\\").replace(/^\\/, "");
  return tail ? `${drive.toUpperCase()}:\\${tail}` : `${drive.toUpperCase()}:\\`;
}

function posixToWslUnc(posixPath, distro) {
  const rest = String(posixPath).replace(/^\/+/, "").replace(/\//g, "\\");
  return `\\\\wsl$\\${distro}\\${rest}`;
}

function wslUncToPosix(native) {
  const match = normalizeSlashesForWin(native).match(WSL_UNC_RE);
  if (!match) return native.replace(/\\/g, "/");
  const rest = match[2] ? `/${match[2].replace(/\\/g, "/")}` : "/";
  return rest;
}

export function windowsPathToPosix(native) {
  const text = String(native);
  const unc = normalizeSlashesForWin(text).match(WSL_UNC_RE);
  if (unc) return wslUncToPosix(text);
  const drive = text.match(/^([A-Za-z]):[\\/]?(.*)$/);
  if (drive) {
    const rest = drive[2].replace(/\\/g, "/");
    return rest ? `/mnt/${drive[1].toLowerCase()}/${rest}` : `/mnt/${drive[1].toLowerCase()}`;
  }
  return text.replace(/\\/g, "/");
}

function joinNative(root, relative) {
  const parts = String(relative)
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw fileError(`relative path must not contain '..': ${JSON.stringify(relative)}`);
  }
  if (process.platform === "win32") return path.win32.join(root, ...parts);
  return path.posix.join(root, ...parts);
}

function environmentError(message) {
  throw fileError(message);
}

function normalizeFileEnvironment(profile, resolveProfile = null) {
  if (!profile) return null;
  if (typeof profile !== "object" || Array.isArray(profile)) environmentError("file environment must be an { on } object.");
  if (!Object.hasOwn(profile, "on") || !String(profile.on || "").trim()) environmentError("file environment requires { on }.");
  try {
    const on = String(profile.on).trim().toLowerCase();
    const user = profile.user ?? (on.startsWith("wsl-") ? DEFAULT_FILE_WSL_USER : undefined);
    const env = resolveProfile ? resolveProfile({ on, user }) : resolveHostEnvironment({ on, user });
    return { on: env.on, profile: env.profile, platform: env.platform, distro: env.distro, user: env.user };
  } catch (error) {
    environmentError(error instanceof Error ? error.message : String(error));
  }
}

function recordFromWindows(native, on = "windows") {
  return {
    native,
    posix: windowsPathToPosix(native),
    windows: native,
    kind: "windows",
    distro: "Windows",
    on,
  };
}

function recordFromWsl(posixPath, distro, user = DEFAULT_FILE_WSL_USER, on = wslEnvironmentOn(distro)) {
  if (!String(distro || "").trim()) throw fileError("WSL path requires an explicit distro.");
  const posix = posixPath.startsWith("/") ? posixPath : `/${posixPath}`;
  const native = process.platform === "win32" ? posixToWslUnc(posix, distro) : posix;
  return { native, posix, windows: native, kind: "wsl", distro, user, on };
}

function recordFromNativePosix(posixPath) {
  const posix = posixPath.startsWith("/") ? posixPath : `/${posixPath}`;
  return { native: posix, posix, windows: posix, kind: "posix", distro: "", user: process.env.USER || "", on: "host" };
}

function parseWslUnc(text, user = DEFAULT_FILE_WSL_USER) {
  const match = normalizeSlashesForWin(text).match(WSL_UNC_RE);
  if (!match) throw fileError(`not a WSL UNC path: ${JSON.stringify(text)}`);
  const distro = match[1];
  const posix = match[2] ? `/${match[2].replace(/\\/g, "/")}` : "/";
  return recordFromWsl(posix, distro, user);
}

function sameEnvironment(left, right) {
  return String(left || "").toLowerCase() === String(right || "").toLowerCase();
}

function assertEnvironment(record, environment, originalPath) {
  if (!environment) return record;
  if (record.kind === "wsl") {
    if (environment.platform !== "wsl" || !sameEnvironment(record.distro, environment.distro)) {
      throw fileError(`path ${JSON.stringify(originalPath)} belongs to ${record.on}, not ${environment.on}`);
    }
    return { ...record, user: environment.user || record.user, on: environment.on };
  }
  if (record.kind === "windows") {
    if (environment.platform === "windows") return { ...record, on: environment.on };
    throw fileError(`path ${JSON.stringify(originalPath)} belongs to windows, not ${environment.on}`);
  }
  return record;
}

/** Resolve a host path. No WSL distro is selected implicitly. */
export function resolveHostPath(input, opts = {}) {
  const raw = String(input ?? "");
  if (!raw.trim()) throw fileError("path must be a non-empty string.");
  const text = raw.trim();
  const kind = classifyHostPath(text);
  const environment = opts.environment || null;
  const explicitUser = opts.user != null && String(opts.user).trim() ? String(opts.user).trim() : "";

  // `/c/...` is a native Git Bash spelling for `C:/...`. Interpret it as a
  // Windows path only when the caller explicitly selected windows-bash; in a
  // WSL profile `/c/...` remains an ordinary POSIX path.
  if (environment?.on === "windows-bash") {
    const gitBashDrive = text.match(GIT_BASH_DRIVE_RE);
    if (gitBashDrive) {
      return recordFromWindows(windowsNative(gitBashDrive[1], gitBashDrive[2] || ""), environment.on);
    }
  }

  if (kind === "windows") {
    const winText = normalizeSlashesForWin(text);
    const long = winText.startsWith("\\\\?\\");
    const body = long ? winText.slice(4) : winText;
    const match = body.match(/^([A-Za-z]):\\(.*)$/) || body.match(/^([A-Za-z]):\\?$/);
    if (!match) throw fileError(`not a Windows path: ${JSON.stringify(text)}`);
    const nativeCore = windowsNative(match[1], match[2] || "");
    return assertEnvironment(recordFromWindows(long ? `\\\\?\\${nativeCore}` : nativeCore), environment, text);
  }

  if (kind === "wsl-unc") {
    return assertEnvironment(parseWslUnc(text, explicitUser || environment?.user || DEFAULT_FILE_WSL_USER), environment, text);
  }

  if (kind === "unc") {
    return assertEnvironment(recordFromWindows(normalizeSlashesForWin(text)), environment, text);
  }

  if (kind === "mnt-drive") {
    const match = text.match(MNT_DRIVE_RE);
    const record = recordFromWindows(windowsNative(match[1], match[2] || ""), environment?.on || "windows");
    if (environment && environment.platform !== "windows" && environment.platform !== "wsl") {
      throw fileError(`path ${JSON.stringify(text)} is not available in ${environment.on}`);
    }
    return record;
  }

  if (kind === "home" || kind === "posix") {
    if (environment) {
      if (environment.platform !== "wsl") {
        throw fileError(`POSIX path ${JSON.stringify(text)} requires a wsl-<distro> environment, not ${environment.on}`);
      }
      const posix = kind === "home"
        ? (text === "~" ? `/home/${environment.user}` : `/home/${environment.user}/${text.slice(2).replace(/^\/+/, "")}`)
        : text;
      return recordFromWsl(posix, environment.distro, environment.user, environment.on);
    }
    if (process.platform === "win32") {
      throw fileError(`POSIX path ${JSON.stringify(text)} has no environment; pass { on: "wsl-<distro>" } or use a \\\\wsl$\\<distro>\\ path`);
    }
    if (kind === "home") {
      const user = process.env.USER || DEFAULT_FILE_WSL_USER;
      return recordFromNativePosix(text === "~" ? `/home/${user}` : `/home/${user}/${text.slice(2).replace(/^\/+/, "")}`);
    }
    return recordFromNativePosix(text);
  }

  const workspace = opts.workspace;
  if (!workspace?.native) {
    throw fileError(`relative path ${JSON.stringify(text)} needs host.workspace.set(...) first`);
  }
  if (environment && workspace.on && !sameEnvironment(environment.on, workspace.on)) {
    throw fileError(`relative path ${JSON.stringify(text)} inherits workspace ${workspace.on}, not ${environment.on}`);
  }
  const native = joinNative(workspace.native, text);
  if (workspace.kind === "wsl") {
    const posix = `${workspace.posix.replace(/\/+$/, "")}/${text.replace(/\\/g, "/")}`;
    return { ...workspace, native, posix, windows: native };
  }
  if (workspace.kind === "posix") {
    const posix = `${workspace.posix.replace(/\/+$/, "")}/${text.replace(/\\/g, "/")}`;
    return { ...workspace, native: posix, posix, windows: posix };
  }
  return recordFromWindows(native, workspace.on || "windows");
}
function windowsPathToGitBash(native) {
  let text = String(native || "").replace(/\\/g, "/");
  if (text.startsWith("//?/")) text = text.slice(4);
  const drive = text.match(/^([A-Za-z]):(?:\/(.*))?$/);
  if (drive) return `/${drive[1].toLowerCase()}${drive[2] ? `/${drive[2]}` : ""}`;
  return text;
}

export function cwdForProfile(record, profile) {
  if (!record) return "";
  if (profile?.cwdStyle === "windows") return record.windows || record.native;
  if (profile?.cwdStyle === "git-bash") return windowsPathToGitBash(record.windows || record.native);
  if (profile?.cwdStyle === "wsl") return record.posix || windowsPathToPosix(record.native);
  throw fileError(`profile ${JSON.stringify(profile?.on || "")} has no cwd strategy`);
}

function byteLength(text) {
  return Buffer.byteLength(String(text), "utf8");
}

const pathMutexes = new Map();

export function lockKeyForPath(nativePath) {
  let key = path.normalize(String(nativePath));
  if (process.platform === "win32") key = key.toLowerCase();
  return key;
}

async function canonicalLockPath(nativePath) {
  try {
    return await fs.realpath(nativePath);
  } catch {
    return nativePath;
  }
}

export async function withPathLocks(nativePaths, fn) {
  const keys = [
    ...new Set(
      await Promise.all(nativePaths.map(async (nativePath) => lockKeyForPath(await canonicalLockPath(nativePath)))),
    ),
  ].sort();
  let wrapped = fn;
  for (let i = keys.length - 1; i >= 0; i -= 1) {
    const key = keys[i];
    const inner = wrapped;
    wrapped = () => {
      const prev = pathMutexes.get(key) || Promise.resolve();
      const done = prev.then(inner, inner);
      const tail = done.then(
        () => undefined,
        () => undefined,
      );
      pathMutexes.set(key, tail);
      tail.then(() => {
        if (pathMutexes.get(key) === tail) pathMutexes.delete(key);
      });
      return done;
    };
  }
  return wrapped();
}

export function pathMutexSize() {
  return pathMutexes.size;
}

function needsLinuxMeta(record) {
  return process.platform === "win32" && record?.kind === "wsl";
}

function runWslScript(record, script, timeoutMs = 8_000) {
  const distro = String(record?.distro || "").trim();
  if (!distro) throw fileError("WSL metadata operation requires an explicit distro.");
  const user = record.user || DEFAULT_FILE_WSL_USER;
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "wsl.exe",
      ["-d", distro, "-u", user, "--", "bash", "--noprofile", "--norc", "-s"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      proc.kill();
      reject(fileError(`WSL metadata timed out after ${timeoutMs}ms for ${record.posix}`));
    }, timeoutMs);
    proc.on("error", (error) => {
      clearTimeout(timer);
      reject(fileError(`WSL metadata spawn failed: ${error.message}`));
    });
    proc.stdin.on("error", () => {});
    proc.stdin.end(`${script}\n`);
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: Number.isInteger(code) ? code : 1, stdout, stderr });
    });
  });
}

async function inspectLinux(record) {
  // Feed bash via stdin (`-s`). Windows spawn would wrap `bash -c` in double
  // quotes and break inner `"$p"`. Keep this script free of `"` anyway.
  const p = shSingleQuote(record.posix);
  const script = [
    `if [ -L ${p} ]; then printf symlink; exit 0; fi`,
    `if [ ! -e ${p} ]; then printf missing; exit 0; fi`,
    `if [ -d ${p} ]; then printf dir; exit 0; fi`,
    `stat -c 'file %a %s' -- ${p}`,
  ].join("; ");
  const result = await runWslScript(record, script);
  if (result.status !== 0) {
    throw fileError(
      `WSL stat failed for ${record.posix}: ${(result.stderr || result.stdout || `exit ${result.status}`).trim()}`,
    );
  }
  const line = result.stdout.trim().split(/\r?\n/).at(-1) || "";
  if (line === "missing") return null;
  if (line === "symlink") throw fileError(`symlink unsupported: ${record.posix}`);
  if (line === "dir") throw fileError(`path is a directory: ${record.posix}`);
  const match = line.match(/^file (\d+) (\d+)$/);
  if (!match) throw fileError(`WSL stat returned ${JSON.stringify(line)} for ${record.posix}`);
  return { mode: Number.parseInt(match[1], 8), size: Number.parseInt(match[2], 10) };
}

async function chmodLinux(record, mode) {
  const octal = (mode & 0o777).toString(8).padStart(3, "0");
  const script = `chmod ${octal} -- ${shSingleQuote(record.posix)}`;
  const result = await runWslScript(record, script);
  if (result.status !== 0) {
    throw fileError(
      `WSL chmod ${octal} failed for ${record.posix}: ${(result.stderr || result.stdout || `exit ${result.status}`).trim()}`,
    );
  }
}

async function inspectPath(record) {
  if (needsLinuxMeta(record)) return inspectLinux(record);
  let stat;
  try {
    stat = await fs.lstat(record.native);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (error?.code === "EISDIR") throw fileError(`symlink unsupported: ${record.native}`);
    throw error;
  }
  if (stat.isSymbolicLink()) throw fileError(`symlink unsupported: ${record.native}`);
  if (stat.isDirectory()) throw fileError(`path is a directory: ${record.native}`);
  return stat;
}

async function atomicWriteFile(record, contents) {
  const existing = await inspectPath(record);
  const targetPath = record.native;
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    if (typeof contents === "string") await fs.writeFile(tmp, contents, "utf8");
    else await fs.writeFile(tmp, contents);
    if (!needsLinuxMeta(record) && existing && Number.isInteger(existing.mode)) {
      await fs.chmod(tmp, existing.mode & 0o777);
    }
    try {
      await fs.rename(tmp, targetPath);
    } catch {
      await fs.copyFile(tmp, targetPath);
      if (!needsLinuxMeta(record) && existing && Number.isInteger(existing.mode)) {
        await fs.chmod(targetPath, existing.mode & 0o777).catch(() => {});
      }
      await fs.unlink(tmp).catch(() => {});
    }
    if (needsLinuxMeta(record) && existing && Number.isInteger(existing.mode)) {
      await chmodLinux(record, existing.mode);
    }
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

function normalizeByteBody(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw fileError("host.writeBytes body must be a Buffer, ArrayBuffer, or ArrayBuffer view.");
}

function splitFileLines(text) {
  const lines = [];
  let start = 0;
  const source = String(text);
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\n") {
      lines.push(source.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < source.length || source.length === 0) lines.push(source.slice(start));
  return lines;
}

export function sliceUtf8Bytes(text, offset, length) {
  const buf = Buffer.from(String(text), "utf8");
  if (!Number.isInteger(offset) || offset < 0) throw fileError("host.read offset must be a non-negative integer.");
  if (length != null && (!Number.isInteger(length) || length < 0)) {
    throw fileError("host.read length must be a non-negative integer.");
  }
  if (offset > buf.length) throw fileError(`host.read offset ${offset} is past ${buf.length} UTF-8 bytes`);
  const end = length == null ? buf.length : offset + length;
  if (end > buf.length) throw fileError(`host.read offset/length ${offset}+${length} exceeds ${buf.length} UTF-8 bytes`);
  const isBoundary = (index) => index <= 0 || index >= buf.length || (buf[index] & 0xc0) !== 0x80;
  if (!isBoundary(offset)) throw fileError("host.read offset splits a UTF-8 code point");
  if (!isBoundary(end)) throw fileError("host.read length splits a UTF-8 code point");
  return buf.subarray(offset, end).toString("utf8");
}

function sliceReadText(text, opts = {}) {
  const hasLineRange = opts.startLine != null || opts.endLine != null;
  const hasByteRange = opts.offset != null || opts.length != null;
  if (hasLineRange && hasByteRange) {
    throw fileError("host.read accepts either startLine/endLine or offset/length, not both.");
  }
  let slice = text;
  if (hasLineRange) {
    const startLine = opts.startLine == null ? 1 : Number(opts.startLine);
    const endLine = opts.endLine == null ? Number.POSITIVE_INFINITY : Number(opts.endLine);
    if (!Number.isInteger(startLine) || startLine < 1) {
      throw fileError("host.read startLine must be a 1-based integer.");
    }
    if (opts.endLine != null && (!Number.isInteger(endLine) || endLine < startLine)) {
      throw fileError("host.read endLine must be an integer >= startLine.");
    }
    const lines = splitFileLines(text);
    slice = lines.slice(startLine - 1, Number.isFinite(endLine) ? endLine : undefined).join("");
  } else if (hasByteRange) {
    const offset = opts.offset == null ? 0 : Number(opts.offset);
    const length = opts.length == null ? undefined : Number(opts.length);
    slice = sliceUtf8Bytes(text, offset, length);
  }
  return slice;
}

async function loadFileText(record, { limit = MAX_FILE_CHARS } = {}) {
  const stat = await inspectPath(record);
  if (!stat) throw fileError(`file not found: ${record.native}`);
  if (Number.isInteger(stat.size) && stat.size > limit) {
    throw fileError(`file exceeds ${limit} characters (${stat.size} bytes): ${record.native}`);
  }
  const text = await fs.readFile(record.native, "utf8");
  if (text.length > limit) {
    throw fileError(`file exceeds ${limit} characters: ${record.native}`);
  }
  return { text, bytes: byteLength(text), stat };
}

function countExact(haystack, needle) {
  if (needle === "") return 0;
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    count += 1;
    from = idx + needle.length;
    if (needle.length === 0) break;
  }
  return count;
}

export function createHostFsApi(slot, { resolveProfile = null } = {}) {
  const isProfile = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "on"));
  const rejectLegacyRouting = (opts, label) => {
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) return;
    if (Object.hasOwn(opts, "distro") || Object.hasOwn(opts, "on")) {
      throw fileError(label + ' routes files with a leading { on: "..." } profile; there is no default distro.');
    }
  };
  const resolve = (filePath, opts = {}, profile = null) => {
    rejectLegacyRouting(opts, "host file API");
    return resolveHostPath(filePath, {
      workspace: slot.workspace,
      environment: profile ? normalizeFileEnvironment(profile, resolveProfile) : null,
      user: opts.user,
    });
  };
  const pathArgs = (first, second, third, label) => {
    if (isProfile(first)) {
      const opts = third ?? {};
      rejectLegacyRouting(opts, label);
      return { profile: first, filePath: second, opts };
    }
    const opts = second ?? {};
    rejectLegacyRouting(opts, label);
    return { profile: null, filePath: first, opts };
  };
  const writeArgs = (first, second, third, fourth) => {
    if (isProfile(first)) {
      const opts = fourth ?? {};
      rejectLegacyRouting(opts, "host.write");
      return { profile: first, filePath: second, body: third, opts };
    }
    const opts = third ?? {};
    rejectLegacyRouting(opts, "host.write");
    return { profile: null, filePath: first, body: second, opts };
  };
  const replaceArgs = (first, second, third, fourth, fifth) => {
    if (isProfile(first)) {
      const opts = fifth ?? {};
      rejectLegacyRouting(opts, "host.replace");
      return { profile: first, filePath: second, oldText: third, newText: fourth, opts };
    }
    const opts = fourth ?? {};
    rejectLegacyRouting(opts, "host.replace");
    return { profile: null, filePath: first, oldText: second, newText: third, opts };
  };
  const patchArgs = (first, second, third) => {
    if (isProfile(first)) {
      const opts = third ?? {};
      rejectLegacyRouting(opts, "host.patch");
      return { profile: first, v4aText: second, opts };
    }
    const opts = second ?? {};
    rejectLegacyRouting(opts, "host.patch");
    return { profile: null, v4aText: first, opts };
  };

  const workspaceApi = {
    get() {
      return slot.workspace?.native ?? null;
    },
    set(input, opts = {}) {
      let profile = null;
      let filePath = input;
      if (isProfile(input)) {
        profile = input;
        filePath = input.cwd;
        opts = {};
        if (typeof filePath !== "string" || !filePath.trim()) {
          throw fileError('host.workspace.set({ on, cwd }) requires a non-empty cwd.');
        }
      } else {
        rejectLegacyRouting(opts, "host.workspace.set");
      }
      const kind = classifyHostPath(filePath);
      if (kind === "relative") {
        throw fileError(`workspace must be an absolute path; got ${JSON.stringify(String(filePath))}`);
      }
      slot.workspace = resolveHostPath(filePath, {
        workspace: null,
        environment: profile ? normalizeFileEnvironment(profile, resolveProfile) : null,
        user: opts.user,
      });
      return slot.workspace.native;
    },
  };

  return {
    workspace: workspaceApi,
    async read(first, second, third) {
      const { profile, filePath, opts } = pathArgs(first, second, third, "host.read");
      const resolved = resolve(filePath, opts, profile);
      const { text } = await loadFileText(resolved, { limit: MAX_FILE_CHARS });
      const slice = sliceReadText(text, opts);
      return { path: resolved.native, text: slice, bytes: byteLength(slice) };
    },
    async readBytes(first, second, third) {
      const { profile, filePath, opts } = pathArgs(first, second, third, "host.readBytes");
      const resolved = resolve(filePath, opts, profile);
      const stat = await inspectPath(resolved);
      if (!stat) throw fileError(`file not found: ${resolved.native}`);
      return fs.readFile(resolved.native);
    },
    async writeBytes(first, second, third, fourth) {
      const { profile, filePath, body, opts } = writeArgs(first, second, third, fourth);
      const bytes = normalizeByteBody(body);
      const resolved = resolve(filePath, opts, profile);
      return withPathLocks([resolved.native], async () => {
        await atomicWriteFile(resolved, bytes);
        return { path: resolved.native, bytes: bytes.length };
      });
    },
    async write(first, second, third, fourth) {
      const { profile, filePath, body, opts } = writeArgs(first, second, third, fourth);
      if (typeof body !== "string") throw fileError("host.write body must be a string.");
      const resolved = resolve(filePath, opts, profile);
      return withPathLocks([resolved.native], async () => {
        await atomicWriteFile(resolved, body);
        return { path: resolved.native, bytes: byteLength(body) };
      });
    },
    async replace(first, second, third, fourth, fifth) {
      const { profile, filePath, oldText, newText, opts } = replaceArgs(first, second, third, fourth, fifth);
      if (typeof oldText !== "string" || typeof newText !== "string") {
        throw fileError("host.replace old and new must be strings.");
      }
      if (oldText === "") throw fileError("host.replace old text must be non-empty.");
      const resolved = resolve(filePath, opts, profile);
      return withPathLocks([resolved.native], async () => {
        const { text } = await loadFileText(resolved);
        const matches = countExact(text, oldText);
        if (matches === 0) {
          throw fileError(`host.replace found 0 matches in ${resolved.native}`, "HOST_REPLACE_NO_MATCH");
        }
        const replaceAll = Boolean(opts.replaceAll);
        if (matches > 1 && !replaceAll) {
          throw fileError(
            `host.replace found ${matches} matches in ${resolved.native}; pass { replaceAll: true } to replace every occurrence`,
            "HOST_REPLACE_AMBIGUOUS_MATCH",
            { matches },
          );
        }
        const next = replaceAll
          ? text.split(oldText).join(newText)
          : text.slice(0, text.indexOf(oldText)) + newText + text.slice(text.indexOf(oldText) + oldText.length);
        await atomicWriteFile(resolved, next);
        return { path: resolved.native, bytes: byteLength(next), replaced: replaceAll ? matches : 1 };
      });
    },
    async patch(first, second, third) {
      const { profile, v4aText, opts } = patchArgs(first, second, third);
      const parsed = parsePatch(v4aText);
      if (parsed.hunks.length === 0) throw fileError("No files were modified.");
      const planned = parsed.hunks.map((hunk) => {
        const resolved = resolve(hunk.path, opts, profile);
        const dest = hunk.type === "update" && hunk.movePath ? resolve(hunk.movePath, opts, profile) : null;
        return { hunk, resolved, dest };
      });
      const lockPaths = planned.flatMap((item) =>
        item.dest ? [item.resolved.native, item.dest.native] : [item.resolved.native],
      );
      return withPathLocks(lockPaths, async () => {
        const files = new Map();
        const moves = [];
        const load = async (record) => {
          const key = lockKeyForPath(record.native);
          if (files.has(key)) return files.get(key);
          const stat = await inspectPath(record);
          const entry = {
            record,
            native: record.native,
            onDisk: Boolean(stat),
            text: stat ? (await loadFileText(record)).text : null,
          };
          files.set(key, entry);
          return entry;
        };
        for (const { hunk, resolved, dest } of planned) {
          const entry = await load(resolved);
          if (hunk.type === "add") {
            entry.text = hunk.contents;
            continue;
          }
          if (hunk.type === "delete") {
            if (entry.text == null) throw fileError(`file not found: ${resolved.native}`);
            entry.text = null;
            continue;
          }
          if (entry.text == null) throw fileError(`file not found: ${resolved.native}`);
          const next = applyChunksToText(entry.text, hunk.chunks, resolved.native);
          if (dest) {
            const target = await load(dest);
            target.text = next;
            entry.text = null;
            moves.push({ from: resolved.native, to: dest.native });
          } else {
            entry.text = next;
          }
        }
        const added = [];
        const modified = [];
        const deleted = [];
        for (const entry of files.values()) {
          if (entry.text == null) {
            if (entry.onDisk) {
              await fs.unlink(entry.native);
              deleted.push({ path: entry.native });
            }
            continue;
          }
          await atomicWriteFile(entry.record, entry.text);
          const row = { path: entry.native, bytes: byteLength(entry.text) };
          if (!entry.onDisk) added.push(row);
          else modified.push(row);
        }
        for (const move of moves) {
          const fromKey = lockKeyForPath(move.from);
          const toKey = lockKeyForPath(move.to);
          const take = (list) => {
            const index = list.findIndex((row) => lockKeyForPath(row.path) === toKey);
            return index >= 0 ? list.splice(index, 1)[0] : null;
          };
          const row = take(added) || take(modified);
          const fromIndex = deleted.findIndex((item) => lockKeyForPath(item.path) === fromKey);
          if (fromIndex >= 0) deleted.splice(fromIndex, 1);
          if (row) modified.push({ path: move.from, bytes: row.bytes, movedTo: move.to });
        }
        return { added, modified, deleted };
      });
    },
  };
}
