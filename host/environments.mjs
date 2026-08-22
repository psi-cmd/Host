import { execFileSync } from "node:child_process";
import { WSL_USER } from "../config.mjs";

const ON_RE = /^[a-z][a-z0-9-]*$/;
const WSL_ON_RE = /^wsl-(.+)$/;
const SSH_ON_RE = /^ssh-/;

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

export function resolveWindowsShellExe(shell = "pwsh") {
  const name = String(shell || "pwsh").trim().toLowerCase() || "pwsh";
  if (name === "powershell" || name === "powershell.exe") {
    return process.env.HOST_POWERSHELL_EXE || "powershell.exe";
  }
  if (name !== "pwsh" && name !== "pwsh.exe") {
    throw new Error(`windows shell must be pwsh or powershell; got ${JSON.stringify(shell)}`);
  }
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

export function listHostEnvironments() {
  const out = [];
  if (process.platform === "win32") {
    out.push({ on: "windows", via: "native", shell: "pwsh" });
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
    throw new Error('use on, not kind/distro. Examples: { on: "windows" }, { on: "wsl-ubuntu" }.');
  }
  const on = String(bag.on ?? "").trim().toLowerCase();
  if (!on) {
    throw new Error(`on is required (windows or wsl-<distro>). Available: ${availableOnText()}`);
  }
  if (!ON_RE.test(on)) {
    throw new Error(`on must be lowercase letters, digits, and hyphen; got ${JSON.stringify(bag.on)}`);
  }
  if (SSH_ON_RE.test(on)) {
    throw new Error("ssh environments are not configured.");
  }
  if (on === "wsl") {
    throw new Error(`on "wsl" is a mechanism, not an environment. Use wsl-<distro> (same PC as windows). Available: ${availableOnText()}`);
  }
  const userRaw = bag.user;
  const user =
    userRaw != null && String(userRaw).trim() !== "" ? String(userRaw).trim() : "";

  if (on === "windows") {
    const shellRaw = bag.shell;
    const shell = shellRaw == null || String(shellRaw).trim() === "" ? "pwsh" : String(shellRaw).trim();
    return {
      on: "windows",
      via: "native",
      kind: "windows",
      distro: "Windows",
      user: user || process.env.USERNAME || process.env.USER || "Windows",
      shell: shell === "powershell" || shell === "powershell.exe" ? "powershell" : "pwsh",
      exe: resolveWindowsShellExe(shell),
    };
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
  if (bag.shell != null && String(bag.shell).trim() !== "") {
    throw new Error("shell is only valid with on: \"windows\".");
  }
  return {
    on: wslEnvironmentOn(distro),
    via: "wsl",
    kind: "wsl",
    distro,
    user: user || WSL_USER,
    shell: "bash",
    exe: "",
  };
}

export function requireProfileLine(first, second, label) {
  if (!first || typeof first !== "object" || Array.isArray(first)) {
    throw new Error(`${label} requires ({ on }, line). on is windows or wsl-<distro>.`);
  }
  if (typeof second !== "string" || !String(second).trim()) {
    throw new Error(`${label} requires a non-empty command line as the second argument.`);
  }
  return { profile: first, line: String(second) };
}
