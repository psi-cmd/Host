import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { IS_WINDOWS_SHELL_BACKEND, WSL_DISTRO, WSL_USER } from "./config.mjs";
import { applyChunksToText, parsePatch } from "./host-v4a.mjs";

export const DEFAULT_FILE_WSL_DISTRO = IS_WINDOWS_SHELL_BACKEND ? "debian" : WSL_DISTRO;
export const DEFAULT_FILE_WSL_USER = IS_WINDOWS_SHELL_BACKEND ? "psi-cmd" : WSL_USER;
export const MAX_READ_CHARS = 200_000;

const WIN_DRIVE_RE = /^(?:\/\/\?\/|\\\\\?\\)?[A-Za-z]:[\\/]/;
const WIN_DRIVE_ONLY_RE = /^(?:\/\/\?\/|\\\\\?\\)?[A-Za-z]:[\\/]?$/;
const WSL_UNC_RE = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(?:\\(.*))?$/i;
const MNT_DRIVE_RE = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/;
const OTHER_UNC_RE = /^\\\\[^\\]/;

function fileError(message) {
  const error = new Error(message);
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

function recordFromWindows(native, distro) {
  return {
    native,
    posix: windowsPathToPosix(native),
    windows: native,
    kind: "windows",
    distro: distro || "Windows",
  };
}

function recordFromWsl(posixPath, distro) {
  const posix = posixPath.startsWith("/") ? posixPath : `/${posixPath}`;
  const native = process.platform === "win32" ? posixToWslUnc(posix, distro) : posix;
  return {
    native,
    posix,
    windows: native,
    kind: "wsl",
    distro,
  };
}

function parseWslUnc(text) {
  const match = normalizeSlashesForWin(text).match(WSL_UNC_RE);
  if (!match) throw fileError(`not a WSL UNC path: ${JSON.stringify(text)}`);
  const distro = match[1];
  const posix = match[2] ? `/${match[2].replace(/\\/g, "/")}` : "/";
  return recordFromWsl(posix, distro);
}

/**
 * Resolve a host path to a Node-native filesystem path.
 * `seenWslDistros` is a Set mutated when a WSL distro is observed.
 */
export function resolveHostPath(input, opts = {}) {
  const raw = String(input ?? "");
  if (!raw.trim()) throw fileError("path must be a non-empty string.");
  const text = raw.trim();
  const kind = classifyHostPath(text);
  const defaultDistro = opts.distro ? String(opts.distro).trim() : DEFAULT_FILE_WSL_DISTRO;
  const seen = opts.seenWslDistros instanceof Set ? opts.seenWslDistros : null;
  const noteDistro = (name) => {
    if (seen && name && name !== "Windows") seen.add(name);
  };
  const requireDistroIfAmbiguous = () => {
    if (opts.distro != null && String(opts.distro).trim()) return;
    if (!seen) return;
    const others = [...seen].filter((name) => name.toLowerCase() !== DEFAULT_FILE_WSL_DISTRO.toLowerCase());
    if (others.length > 0) {
      throw fileError(
        `POSIX path ${JSON.stringify(text)} is ambiguous after a second WSL distro was used; pass { distro } or a \\\\wsl$\\<distro>\\ UNC path`,
      );
    }
  };

  if (kind === "windows") {
    const winText = normalizeSlashesForWin(text);
    const long = winText.startsWith("\\\\?\\");
    const body = long ? winText.slice(4) : winText;
    const match = body.match(/^([A-Za-z]):\\(.*)$/) || body.match(/^([A-Za-z]):\\?$/);
    if (!match) throw fileError(`not a Windows path: ${JSON.stringify(text)}`);
    const nativeCore = windowsNative(match[1], match[2] || "");
    return recordFromWindows(long ? `\\\\?\\${nativeCore}` : nativeCore, "Windows");
  }

  if (kind === "wsl-unc") {
    const record = parseWslUnc(text);
    noteDistro(record.distro);
    return record;
  }

  if (kind === "unc") {
    return recordFromWindows(normalizeSlashesForWin(text), "Windows");
  }

  if (kind === "mnt-drive") {
    const match = text.match(MNT_DRIVE_RE);
    return recordFromWindows(windowsNative(match[1], match[2] || ""), "Windows");
  }

  if (kind === "home") {
    requireDistroIfAmbiguous();
    const rest = text === "~" ? "" : text.slice(2);
    const posix = rest ? `/home/${DEFAULT_FILE_WSL_USER}/${rest.replace(/^\/+/, "")}` : `/home/${DEFAULT_FILE_WSL_USER}`;
    noteDistro(defaultDistro);
    return recordFromWsl(posix, defaultDistro);
  }

  if (kind === "posix") {
    requireDistroIfAmbiguous();
    noteDistro(defaultDistro);
    return recordFromWsl(text, defaultDistro);
  }

  const workspace = opts.workspace;
  if (!workspace?.native) {
    throw fileError(
      `relative path ${JSON.stringify(text)} needs host.workspace.set(...) first`,
    );
  }
  const native = joinNative(workspace.native, text);
  if (workspace.kind === "wsl") {
    const posix = `${workspace.posix.replace(/\/+$/, "")}/${text.replace(/\\/g, "/")}`;
    noteDistro(workspace.distro);
    return {
      native,
      posix,
      windows: native,
      kind: "wsl",
      distro: workspace.distro,
    };
  }
  return recordFromWindows(native, workspace.distro || "Windows");
}

export function cwdForKind(record, kind) {
  if (!record) return "";
  if (kind === "windows") return record.windows || record.native;
  return record.posix || windowsPathToPosix(record.native);
}

function byteLength(text) {
  return Buffer.byteLength(String(text), "utf8");
}

async function atomicWriteFile(targetPath, contents) {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(tmp, contents, "utf8");
    try {
      await fs.rename(tmp, targetPath);
    } catch {
      await fs.copyFile(tmp, targetPath);
      await fs.unlink(tmp).catch(() => {});
    }
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

async function readTextFile(nativePath) {
  let stat;
  try {
    stat = await fs.stat(nativePath);
  } catch (error) {
    if (error?.code === "ENOENT") throw fileError(`file not found: ${nativePath}`);
    throw error;
  }
  if (stat.isDirectory()) throw fileError(`path is a directory: ${nativePath}`);
  if (stat.size > MAX_READ_CHARS) {
    throw fileError(`file exceeds ${MAX_READ_CHARS} characters (${stat.size} bytes): ${nativePath}`);
  }
  const text = await fs.readFile(nativePath, "utf8");
  if (text.length > MAX_READ_CHARS) {
    throw fileError(`file exceeds ${MAX_READ_CHARS} characters: ${nativePath}`);
  }
  return { text, bytes: byteLength(text) };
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

export function createHostFsApi(slot) {
  if (!slot.seenWslDistros) slot.seenWslDistros = new Set();

  const resolve = (filePath, opts = {}) =>
    resolveHostPath(filePath, {
      workspace: slot.workspace,
      distro: opts.distro,
      seenWslDistros: slot.seenWslDistros,
    });

  const workspaceApi = {
    get() {
      return slot.workspace?.native ?? null;
    },
    set(filePath, opts = {}) {
      const kind = classifyHostPath(filePath);
      if (kind === "relative") {
        throw fileError(`workspace must be an absolute path; got ${JSON.stringify(String(filePath))}`);
      }
      slot.workspace = resolveHostPath(filePath, {
        workspace: null,
        distro: opts.distro,
        seenWslDistros: slot.seenWslDistros,
      });
      return slot.workspace.native;
    },
  };

  return {
    workspace: workspaceApi,
    async read(filePath, opts = {}) {
      const resolved = resolve(filePath, opts);
      const { text, bytes } = await readTextFile(resolved.native);
      return { path: resolved.native, text, bytes };
    },
    async write(filePath, body, opts = {}) {
      if (typeof body !== "string") throw fileError("host.write body must be a string.");
      const resolved = resolve(filePath, opts);
      await atomicWriteFile(resolved.native, body);
      return { path: resolved.native, bytes: byteLength(body) };
    },
    async replace(filePath, oldText, newText, opts = {}) {
      if (typeof oldText !== "string" || typeof newText !== "string") {
        throw fileError("host.replace old and new must be strings.");
      }
      if (oldText === "") throw fileError("host.replace old text must be non-empty.");
      const resolved = resolve(filePath, opts);
      const { text } = await readTextFile(resolved.native);
      const matches = countExact(text, oldText);
      if (matches === 0) {
        throw fileError(`host.replace found 0 matches in ${resolved.native}`);
      }
      const replaceAll = Boolean(opts.replaceAll);
      if (matches > 1 && !replaceAll) {
        throw fileError(
          `host.replace found ${matches} matches in ${resolved.native}; pass { replaceAll: true } to replace every occurrence`,
        );
      }
      const next = replaceAll
        ? text.split(oldText).join(newText)
        : text.slice(0, text.indexOf(oldText)) + newText + text.slice(text.indexOf(oldText) + oldText.length);
      await atomicWriteFile(resolved.native, next);
      return { path: resolved.native, bytes: byteLength(next), replaced: replaceAll ? matches : 1 };
    },
    async patch(v4aText, opts = {}) {
      const parsed = parsePatch(v4aText);
      if (parsed.hunks.length === 0) throw fileError("No files were modified.");
      const added = [];
      const modified = [];
      const deleted = [];
      for (const hunk of parsed.hunks) {
        const resolved = resolve(hunk.path, opts);
        if (hunk.type === "add") {
          await atomicWriteFile(resolved.native, hunk.contents);
          added.push({ path: resolved.native, bytes: byteLength(hunk.contents) });
          continue;
        }
        if (hunk.type === "delete") {
          try {
            await fs.unlink(resolved.native);
          } catch (error) {
            if (error?.code === "ENOENT") throw fileError(`file not found: ${resolved.native}`);
            throw error;
          }
          deleted.push({ path: resolved.native });
          continue;
        }
        const { text } = await readTextFile(resolved.native);
        const next = applyChunksToText(text, hunk.chunks, resolved.native);
        if (hunk.movePath) {
          const dest = resolve(hunk.movePath, opts);
          await atomicWriteFile(dest.native, next);
          await fs.unlink(resolved.native);
          modified.push({
            path: resolved.native,
            bytes: byteLength(next),
            movedTo: dest.native,
          });
        } else {
          await atomicWriteFile(resolved.native, next);
          modified.push({ path: resolved.native, bytes: byteLength(next) });
        }
      }
      return { added, modified, deleted };
    },
  };
}
