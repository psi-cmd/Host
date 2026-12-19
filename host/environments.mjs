import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { HOST_DEFAULT_WSL_USER } from "./defaults.mjs";
import { HostError } from "./errors.mjs";

const ON_RE = /^[a-z][a-z0-9-]*$/;
const WSL_ON_RE = /^wsl-(.+)$/;
const LOCKED_PROFILE_FIELDS = ["profile", "platform", "via", "shell", "exe", "runtime", "cwdStyle"];

let listedDistros = null;

export function linuxBashIdentity(release) {
  const { ID, VERSION_ID } = parseEnv(release);
  const distro = ID?.toLowerCase();
  // Keep the original distro ID in metadata even when its separators need slugging.
  const slug = distro?.replace(/[._-]+/g, "-");
  const usable = slug && ON_RE.test(slug) && !slug.endsWith("-")
    && slug !== "windows" && slug !== "macos" && !/^wsl(?:-|$)/.test(slug);
  return {
    on: usable ? `${slug}-bash` : "linux-bash",
    platform: "linux",
    ...(usable && { distro }),
    ...(VERSION_ID && { version: VERSION_ID }),
  };
}

function nativeBashIdentity() {
  if (process.platform === "linux") {
    for (const file of ["/etc/os-release", "/usr/lib/os-release"]) {
      try {
        return linuxBashIdentity(fs.readFileSync(file, "utf8"));
      } catch {
        // Minimal installations may have only the vendor file or neither file.
      }
    }
    return linuxBashIdentity("");
  }
  if (process.platform === "darwin") {
    const identity = { on: "macos-bash", platform: "macos" };
    try {
      identity.version = execFileSync("/usr/bin/sw_vers", ["-productVersion"], {
        encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // Version metadata is optional.
    }
    return identity;
  }
  return null;
}

const identity = nativeBashIdentity();
const nativeBash = identity?.on;
const nativeProfile = identity && { ...identity, arch: process.arch, via: "native", shell: "bash" };

// Older scripts may still select linux-bash. Only advertise the canonical name.
export function localProfileName(on) {
  return process.platform === "linux" && on === "linux-bash" ? nativeBash : on;
}

const bashMissing = { reason: "No executable Bash found", hint: "Install Bash or set HOST_BASH_EXE to its absolute path." };

function findNativeBash() {
  const override = process.env.HOST_BASH_EXE?.trim();
  const candidates = override ? [override] : ["/bin/bash", ...(process.env.PATH || "").split(":").map(dir => path.join(dir, "bash"))];
  for (const exe of candidates) {
    if (!path.isAbsolute(exe)) continue;
    try {
      fs.accessSync(exe, fs.constants.X_OK);
      if (fs.statSync(exe).isFile()) return exe;
    } catch {
      // Missing or not executable by the Host account.
    }
  }
  return "";
}

export function wslEnvironmentOn(distro) {
  const slug = String(distro || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) throw new Error("WSL distro name is empty.");
  return `wsl-${slug}`;
}

function decodeWslList(stdout) {
  if (stdout == null) return "";
  const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), "utf8");
  if (!buf.length) return "";
  const utf16 = buf.includes(0);
  return (utf16 ? buf.toString("utf16le") : buf.toString("utf8")).replace(/^\uFEFF/, "");
}

export function listWslDistros() {
  if (process.platform !== "win32") return [];
  if (listedDistros) return listedDistros;
  try {
    // stderr is dropped: without WSL, wsl.exe prints an install notice there.
    const result = execFileSync("wsl.exe", ["-l", "-q"], {
      encoding: "buffer",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    listedDistros = decodeWslList(result)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    listedDistros = [];
  }
  return listedDistros;
}

export function resetWslDistroCache() {
  listedDistros = null;
}

function findWslDistro(slug) {
  const want = `wsl-${String(slug || "").toLowerCase()}`;
  return listWslDistros().find((name) => wslEnvironmentOn(name) === want) || "";
}

const PWSH_MISSING = "PowerShell 7 (pwsh.exe) was not found";
const PWSH_HINT = "Install PowerShell 7 (for example: winget install Microsoft.PowerShell) or set HOST_PWSH_EXE.";
const GIT_BASH_MISSING = "Git Bash was not found";
const GIT_BASH_HINT = "Install Git for Windows or set HOST_GIT_BASH_EXE.";

function profileUnavailable(on, reason, hint) {
  return new HostError("PROFILE_UNAVAILABLE", `profile ${JSON.stringify(on)} is not available on this machine: ${reason}. ${hint}`, {
    details: { on, reason, hint },
  });
}

/** PowerShell 7's path, or "" when it is not installed. */
export function findWindowsShellExe() {
  if (process.env.HOST_PWSH_EXE) return process.env.HOST_PWSH_EXE;
  try {
    const out = execFileSync("where.exe", ["pwsh"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const first = out.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (first) return first;
  } catch {
    // fall through
  }
  return existingFile(path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"));
}

export function resolveWindowsShellExe(on = "windows-pwsh") {
  const exe = findWindowsShellExe();
  if (!exe) throw profileUnavailable(on, PWSH_MISSING, PWSH_HINT);
  return exe;
}

function existingFile(candidate) {
  const text = String(candidate || "").trim();
  if (!text) return "";
  try {
    return fs.statSync(text).isFile() ? text : "";
  } catch {
    return "";
  }
}

function gitBashCandidatesFromGitExe(gitExe) {
  const out = [];
  let cursor = path.dirname(String(gitExe || ""));
  for (let depth = 0; cursor && depth < 4; depth += 1) {
    out.push(path.join(cursor, "bin", "bash.exe"), path.join(cursor, "usr", "bin", "bash.exe"));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return out;
}

export function resolveGitBashExe() {
  const override = String(process.env.HOST_GIT_BASH_EXE || "").trim();
  if (override) {
    const resolved = existingFile(override);
    if (resolved) return resolved;
    throw new Error(`HOST_GIT_BASH_EXE does not point to a file: ${JSON.stringify(override)}`);
  }

  const candidates = [];
  try {
    const output = execFileSync("where.exe", ["git"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    for (const gitExe of output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
      candidates.push(...gitBashCandidatesFromGitExe(gitExe));
    }
  } catch {
    // Fall through to the standard Git for Windows installation roots.
  }
  candidates.push(
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Git", "bin", "bash.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "", "Git", "bin", "bash.exe"),
  );
  for (const candidate of candidates) {
    const resolved = existingFile(candidate);
    if (resolved) return resolved;
  }
  throw profileUnavailable("windows-bash", GIT_BASH_MISSING, GIT_BASH_HINT);
}

function lockedProfile(on, fields) {
  return Object.freeze({ on, profile: on, ...fields });
}

function rejectProfileOverrides(bag, on) {
  for (const field of LOCKED_PROFILE_FIELDS) {
    if (Object.hasOwn(bag, field)) {
      throw new Error(`profile ${JSON.stringify(on || bag.on || "")} locks ${field}; choose a different on profile instead.`);
    }
  }
}

export function listHostEnvironments() {
  const out = [];
  if (nativeBash && findNativeBash()) out.push({ ...nativeProfile });
  if (process.platform === "win32") {
    try {
      resolveGitBashExe();
      out.push({ on: "windows-bash", via: "native", shell: "bash" });
    } catch {
      // Do not advertise an unavailable profile.
    }
    if (findWindowsShellExe()) {
      out.push({ on: "windows-pwsh", via: "native", shell: "pwsh" });
      out.push({ on: "windows-pwsh-admin", via: "native", shell: "pwsh" });
    }
  }
  for (const distro of listWslDistros()) {
    out.push({ on: wslEnvironmentOn(distro), via: "wsl", distro });
  }
  return out;
}

/**
 * Built-in profiles this machine cannot provide, with the reason and what to
 * install: { on, available: false, reason, hint }. WSL is left out; a machine
 * without distributions simply lists no wsl-* profiles.
 */
export function listUnavailableHostEnvironments() {
  if (nativeBash && !findNativeBash()) return [{ ...nativeProfile, available: false, ...bashMissing }];
  if (process.platform !== "win32") return [];
  const out = [];
  try {
    resolveGitBashExe();
  } catch (error) {
    const reason = error?.details?.reason || GIT_BASH_MISSING;
    out.push({ on: "windows-bash", available: false, reason, hint: error?.details?.hint || GIT_BASH_HINT });
  }
  if (!findWindowsShellExe()) {
    for (const on of ["windows-pwsh", "windows-pwsh-admin"]) out.push({ on, available: false, reason: PWSH_MISSING, hint: PWSH_HINT });
  }
  return out;
}

function availableOnText() {
  const names = listHostEnvironments().map((item) => item.on);
  return names.length ? names.join(", ") : "(none)";
}

export function resolveHostEnvironment(input = {}) {
  const bag = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  if (Object.hasOwn(bag, "kind") || Object.hasOwn(bag, "distro")) {
    throw new Error(`use on, not kind/distro. Example: { on: "${nativeBash || "windows-bash"}" }.`);
  }
  const on = localProfileName(String(bag.on ?? "").trim().toLowerCase());
  if (!on) {
    throw new Error(`on is required (${nativeBash || "windows-bash, windows-pwsh, or wsl-<distro>"}). Available: ${availableOnText()}`);
  }
  if (!ON_RE.test(on)) {
    throw new Error(`on must be lowercase letters, digits, and hyphen; got ${JSON.stringify(bag.on)}`);
  }
  rejectProfileOverrides(bag, on);
  if (on === "wsl") {
    throw new Error(`on "wsl" is a mechanism, not an environment. Use wsl-<distro> (same PC as windows). Available: ${availableOnText()}`);
  }
  const userRaw = bag.user;
  const user =
    userRaw != null && String(userRaw).trim() !== "" ? String(userRaw).trim() : "";

  if (on === nativeBash) {
    const exe = findNativeBash();
    if (!exe) throw profileUnavailable(on, bashMissing.reason, bashMissing.hint);
    const account = process.env.USER || os.userInfo().username;
    if (user && user !== account) throw new Error(`${on} runs as the Host account and cannot switch users.`);
    return lockedProfile(on, {
      ...nativeProfile, user: account,
      exe, runtime: "posix-bash", cwdStyle: "posix",
    });
  }

  if (on === "windows") {
    throw new Error('on "windows" is ambiguous. Choose the locked profile windows-bash or windows-pwsh.');
  }
  if (on === "windows-bash") {
    return lockedProfile(on, {
      via: "native",
      platform: "windows",
      distro: "Windows",
      user: user || process.env.USERNAME || process.env.USER || "Windows",
      shell: "bash",
      exe: resolveGitBashExe(),
      runtime: "windows-bash",
      cwdStyle: "git-bash",
    });
  }
  if (on === "windows-pwsh" || on === "windows-pwsh-admin") {
    return lockedProfile(on, {
      via: "native",
      platform: "windows",
      distro: "Windows",
      user: user || process.env.USERNAME || process.env.USER || "Windows",
      shell: "pwsh",
      exe: resolveWindowsShellExe(on),
      runtime: on,
      cwdStyle: "windows",
    });
  }

  const wsl = WSL_ON_RE.exec(on);
  if (!wsl) {
    throw new Error(
      `on ${JSON.stringify(bag.on)} is not an environment. WSL guests are wsl-<distro> (interoperable with windows on this PC), not a separate machine. Available: ${availableOnText()}`,
    );
  }
  const distro = findWslDistro(wsl[1]);
  if (!distro) {
    const none = listWslDistros().length === 0 ? " WSL reports no installed distributions on this machine." : "";
    throw new Error(`unknown environment ${JSON.stringify(on)}.${none} Available: ${availableOnText()}`);
  }
  return lockedProfile(wslEnvironmentOn(distro), {
    via: "wsl",
    platform: "wsl",
    distro,
    user: user || HOST_DEFAULT_WSL_USER,
    shell: "bash",
    exe: "",
    runtime: "wsl-bash",
    cwdStyle: "wsl",
  });
}

function describeArgument(value) {
  if (value === undefined) return "nothing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "string") return value.trim() ? "a string" : "an empty string";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

function isProfileOptions(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function requireProfileLine(first, second, label) {
  // (line, { on }) is an unambiguous swap of the canonical ({ on }, line).
  if (typeof first === "string" && isProfileOptions(second) && Object.hasOwn(second, "on")) {
    [first, second] = [second, first];
  }
  const example = `${label}({ on: "${nativeBash || "windows-bash"}" }, "git status")`;
  if (!isProfileOptions(first)) {
    throw new Error(
      `${label} requires ({ on }, line); got ${describeArgument(first)} then ${describeArgument(second)}. on names an execution profile, e.g. ${example}.`,
    );
  }
  if (typeof second !== "string" || !second.trim()) {
    throw new Error(
      `${label} requires a non-empty command line as the second argument; got ${describeArgument(second)}, e.g. ${example}. Multi-line scripts are easier as a raw bang cell (! <profile> run <target> … ! <EOF>).`,
    );
  }
  return { profile: first, line: String(second) };
}
