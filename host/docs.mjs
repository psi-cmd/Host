import fs from "node:fs";
import path from "node:path";
import { missingGuiPackage, resolveHostGuiBun } from "./automation/gui.mjs";
import { listHostEnvironments, listUnavailableHostEnvironments } from "./environments.mjs";
import { OCR_NATIVE_FILE } from "./ocr.mjs";
import { HostError } from "./errors.mjs";

// Only registered topic names may be used as filenames.
// This table is the only topic index: host.doc() and the README manual's
// {{host_doc_index}} token are both rendered from it.
const topics = new Map([
  ["runtime", "background executions, trace, cancellation, namespace keys, errors and seek()"],
  ["profiles", "admin/UAC consoles, flow-local adapters and SSH, remote Hosts, HostLink, and profile helpers"],
  ["bang", "raw run/console/write/patch/readme/host_apply grammar, result binding, and nested delimiters"],
  ["files", "profile routing, text/byte APIs, read projection, and patch hunk diagnostics"],
  ["messaging", "peer mail, inbox history, listeners, and Self provider binding"],
  ["tasks", "persistent work, claims, reports, threads, and timeout observation"],
  ["observe", "image/audio inputs and how media reaches the client"],
  ["ocr", "local Windows OCR: image inputs, recognized text, and pixel word boxes"],
  ["automation", "browser, CDP, desktop, and GUI handle semantics"],
  ["frida", "native sessions, control endpoints, byte results, and probes"],
  ["mcp", "configured nested MCP clients"],
  ["elevated", "capability authoring, factories, background access, and routines"],
  ["attach", "operator Node REPL attachment and detach lifecycle"],
]);

export const HOST_DOC_INDEX_TOKEN = "{{host_doc_index}}";

function describeProfile(row) {
  const prefix = "- `" + row.on + "` — ";
  if (row.available === false) return prefix + "unavailable (" + row.reason + "). " + row.hint;
  if (row.via === "wsl") return prefix + "Bash in WSL (" + row.distro + "). Use guest paths.";
  if (row.on === "windows-pwsh-admin") return prefix + "elevated PowerShell 7, console-only. Read `host.doc(\"profiles\")` before use.";
  if (row.on === "windows-pwsh") return prefix + "PowerShell 7 for Windows commands.";
  if (row.on === "windows-bash") return prefix + "Git Bash on Windows.";
  const os = [row.platform, row.distro, row.version, row.arch].filter(Boolean).join(" ");
  return prefix + "native Bash (" + os + "). Use POSIX paths.";
}

function hasCommand(name) {
  const exe = process.platform === "win32" ? name + ".exe" : name;
  return (process.env.PATH || "").split(path.delimiter).some(dir => {
    if (!dir) return false;
    const file = path.join(dir, exe);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

function hasModule(name, adjacentFile) {
  try {
    return fs.existsSync(new URL(adjacentFile || "", import.meta.resolve(name)));
  } catch {
    return false;
  }
}

function guiDependency() {
  const missing = missingGuiPackage();
  if (missing) return missing;
  if (resolveHostGuiBun() !== "bun") return null;
  return hasCommand("bun") ? null : "Bun";
}

// The same snapshot drives the startup guide, the index and every topic.
// Connected machines and per-flow adapters belong only in live discovery.
export function createHostDocs({ windows, profiles, missingGui, ocr, frida = true, ffmpeg = true, sharp = true }) {
  const available = profiles.filter(row => row.available !== false);
  const has = name => available.some(row => row.on === name);
  const shell = available.find(row => row.on === "windows-pwsh")
    ?? available.find(row => row.shell === "bash" || row.via === "wsl");
  const admin = has("windows-pwsh-admin");
  const gui = windows && !missingGui;
  const flags = {
    gui, admin, ocr, frida, no_ffmpeg: !ffmpeg, no_sharp: !sharp, shell: !!shell, git_bash: has("windows-bash"),
    native_posix: !windows, windows, wsl: available.some(row => row.via === "wsl"),
  };
  const summaries = new Map(topics);
  if (!admin) summaries.set("profiles", "flow-local adapters and SSH, remote Hosts, HostLink, and profile helpers");
  if (!gui) summaries.set("automation", "browser and CDP handle semantics");
  if (!ocr) summaries.delete("ocr");
  if (!frida) summaries.delete("frida");
  const index = [...summaries].map(([name, summary]) => `- \`host.doc("${name}")\` — ${summary}.`).join("\n");
  const notes = [];
  if (windows && missingGui) notes.push("- Desktop automation unavailable (missing " + missingGui + ").");
  if (windows && !ocr) notes.push("- Local OCR unavailable (missing native addon).");
  if (!frida) notes.push("- Frida unavailable (missing package or native binding).");
  if (!ffmpeg) notes.push("- Audio conversion unavailable (FFmpeg missing from PATH and HOST_FFMPEG_EXE). Unmodified WAV and MP3 still work.");
  if (!sharp) notes.push("- Image cropping unavailable (missing sharp). Uncropped images still work.");
  const rows = profiles.map(describeProfile);
  if (!shell) rows.push("No built-in command shell is available. Check `host.profiles.list()` for a connected target with the required capability.");
  const pwsh = shell?.shell === "pwsh";
  const fields = {
    host_doc_index: index,
    host_profiles: rows.join("\n"),
    host_missing: notes.length ? "\n" + notes.join("\n") + "\n" : "",
    host_shell: shell?.on ?? "<profile>",
    host_pwd: pwsh ? "Get-Location" : "pwd",
    host_listing: pwsh ? "Get-ChildItem -LiteralPath . | Select-Object -First 3" : "ls -A | head -n 3",
    host_workspace: windows && shell?.via !== "wsl" ? "C:/work/project" : "/path/to/project",
    host_wsl: available.find(row => row.via === "wsl")?.on ?? "<wsl-profile>",
  };
  function render(text) {
    return text.replace(/\{\{#host_(\w+)\}\}([\s\S]*?)\{\{\/host_\1\}\}/g,
      (whole, key, body) => Object.hasOwn(flags, key) ? (flags[key] ? body : "") : whole)
      .replace(/\{\{(host_\w+)\}\}/g, (whole, key) => fields[key] ?? whole);
  }
  function read(topic) {
    if (topic === undefined) return [
      "# Host documentation", "",
      "Call host.doc(topic) for one topic's full text. Calls are synchronous and read-only.",
      "", index, "", "For domain capabilities, use host.elevated.list() and host.elevated.doc(name).",
    ].join("\n");
    if (topic === "ocr" && !ocr) return "# Host local OCR\n\nUnavailable here. " +
      (windows ? "The native OCR addon is missing." : "Pixel-coordinate OCR requires Windows.");
    if (topic === "frida" && !frida) return "# Host Frida\n\nUnavailable here. The package or its native binding is missing.";
    if (!summaries.has(topic)) {
      throw new HostError("HOST_DOC_TOPIC_UNKNOWN", "Unknown Host documentation topic. Call host.doc() for available topics.",
        { details: { topics: [...summaries.keys()] } });
    }
    return render(fs.readFileSync(new URL(`../skills/host/${topic}.md`, import.meta.url), "utf8"));
  }
  return { render, read, index, topics: () => [...summaries].map(([name, summary]) => ({ name, summary })) };
}

let snapshot;
function hostDocs() {
  const windows = process.platform === "win32";
  return snapshot ??= createHostDocs({
    windows,
    profiles: [...listHostEnvironments(), ...listUnavailableHostEnvironments()],
    missingGui: windows && guiDependency(),
    ocr: windows && fs.existsSync(OCR_NATIVE_FILE),
    frida: hasModule("frida", "../frida_binding.node"),
    ffmpeg: process.env.HOST_FFMPEG_EXE?.trim() ? fs.existsSync(process.env.HOST_FFMPEG_EXE.trim()) : hasCommand("ffmpeg"),
    sharp: hasModule("sharp"),
  });
}

export function listHostDocTopics() { return hostDocs().topics(); }
export function renderHostDocIndex() { return hostDocs().index; }
export function renderHostManual(text) { return hostDocs().render(text); }
export function readHostDoc(topic) { return hostDocs().read(topic); }
