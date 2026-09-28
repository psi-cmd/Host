import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOST_DEFAULT_WSL_USER } from "./defaults.mjs";

const ON_RE = /^[a-z][a-z0-9-]*$/;
const WSL_ON_RE = /^wsl-(.+)$/;
const LOCKED_PROFILE_FIELDS = ["profile", "platform", "via", "shell", "exe", "runtime", "cwdStyle"];

let listedDistros = null;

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
  if (listedDistros) return listedDistros;
  try {
    const result = execFileSync("wsl.exe", ["-l", "-q"], {
      encoding: "buffer",
      windowsHide: true,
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

export function resolveWindowsShellExe() {
  if (process.env.HOST_PWSH_EXE) return process.env.HOST_PWSH_EXE;
  try {
    const out = execFileSync("where.exe", ["pwsh"], { encoding: "utf8", windowsHide: true });
    const first = out.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (first) return first;
  } catch {
    // fall through
  }
  return "pwsh.exe";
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
    const output = execFileSync("where.exe", ["git"], { encoding: "utf8", windowsHide: true });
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
  throw new Error("Git Bash was not found. Install Git for Windows or set HOST_GIT_BASH_EXE.");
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
  if (process.platform === "win32") {
    try {
      resolveGitBashExe();
      out.push({ on: "windows-bash", via: "native", shell: "bash" });
    } catch {
      // Do not advertise an unavailable profile.
    }
    out.push({ on: "windows-pwsh", via: "native", shell: "pwsh" });
    out.push({ on: "windows-pwsh-admin", via: "native", shell: "pwsh" });
  }
  for (const distro of listWslDistros()) {
    out.push({ on: wslEnvironmentOn(distro), via: "wsl", distro });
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
    throw new Error('use on, not kind/distro. Examples: { on: "windows-bash" }, { on: "windows-pwsh" }, { on: "wsl-ubuntu" }.');
  }
  const on = String(bag.on ?? "").trim().toLowerCase();
  if (!on) {
    throw new Error(`on is required (windows-bash, windows-pwsh, or wsl-<distro>). Available: ${availableOnText()}`);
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
      exe: resolveWindowsShellExe(),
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
    throw new Error(`unknown environment ${JSON.stringify(on)}. Available: ${availableOnText()}`);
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
  const example = `${label}({ on: "windows-bash" }, "git status")`;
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
