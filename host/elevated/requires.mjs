// meta.json "requires": what a capability needs from the machine before its
// factory can work. Strings are free-text notes (shown, never checked).
// Objects are checked on load and in host.elevated.list():
//   { kind: "exe", name }          a command on PATH, or an existing file path
//   { kind: "npm", name }          a package installed for the capability
//   { kind: "secret", name }       a secrets.env key (or environment variable);
//                                  name may be an array meaning "any of these"
//   { kind: "profile", name }      an available execution profile
//   { kind: "file", name }         an existing path; ~ and %VAR% expand, and a
//                                  relative path is relative to the Host root
//   { kind: "platform", name }     process.platform, for example "win32"
// Each object may add hint (what to do), doc (a bootstrap document) and
// optional: true (reported, but load proceeds).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostError } from "../errors.mjs";
import { listProfileInfos } from "../profiles/registry.mjs";

export const REQUIREMENT_KINDS = Object.freeze(["exe", "npm", "secret", "profile", "file", "platform"]);

/** Validate one requires entry; strings stay strings. */
export function normalizeRequirement(item) {
  if (typeof item === "string") {
    const text = item.trim();
    if (!text) throw new Error("elevated requires entries must be non-empty strings or objects.");
    return text;
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("elevated requires entries must be non-empty strings or { kind, name } objects.");
  }
  const kind = String(item.kind ?? "").trim();
  if (!REQUIREMENT_KINDS.includes(kind)) {
    throw new Error(`elevated requires kind must be one of ${REQUIREMENT_KINDS.join(", ")}; got ${JSON.stringify(item.kind)}.`);
  }
  const names = (Array.isArray(item.name) ? item.name : [item.name]).map((name) => String(name ?? "").trim());
  if (!names.length || names.some((name) => !name)) throw new Error(`elevated requires ${kind} entry needs a name.`);
  const out = { kind, name: Array.isArray(item.name) ? names : names[0] };
  for (const key of ["hint", "doc"]) if (item[key] != null && String(item[key]).trim()) out[key] = String(item[key]).trim();
  if (item.optional === true) out.optional = true;
  return out;
}

function expandPath(value, root) {
  let text = String(value).replace(/%([^%]+)%/g, (whole, key) => process.env[key] ?? whole);
  if (text === "~" || text.startsWith("~/") || text.startsWith("~\\")) text = path.join(os.homedir(), text.slice(1));
  return path.isAbsolute(text) ? text : path.resolve(root, text);
}

function onPath(command) {
  try {
    const finder = process.platform === "win32" ? "where.exe" : "which";
    execFileSync(finder, [command], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

// Installed beside the capability (walking up its folders) or in the Host
// root, as for capabilities kept outside the repository.
function hasPackage(fromDir, name, root) {
  let dir = fromDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, "node_modules", name, "package.json"))) return true;
    const parent = path.dirname(dir);
    if (parent === dir || path.resolve(dir) === path.resolve(root)) break;
    dir = parent;
  }
  return fs.existsSync(path.join(root, "node_modules", name, "package.json"));
}

function present(req, context) {
  const names = Array.isArray(req.name) ? req.name : [req.name];
  switch (req.kind) {
    case "exe":
      return names.some((name) => (/[\\/]/.test(name) ? fs.existsSync(expandPath(name, context.root)) : onPath(name)));
    case "npm":
      return names.some((name) => hasPackage(context.capabilityDir, name, context.root));
    case "secret":
      return names.some((name) => String(context.secrets?.[name] ?? process.env[name] ?? "").trim() !== "");
    case "profile": {
      const available = new Set(context.profiles().filter((row) => row.available !== false).map((row) => row.on));
      return names.some((name) => available.has(name));
    }
    case "file":
      return names.some((name) => fs.existsSync(expandPath(name, context.root)));
    case "platform":
      return names.includes(process.platform);
    default:
      return true;
  }
}

/**
 * Check a capability's requires. Returns { ready, missing[], optionalMissing[] };
 * ready is false when a non-optional entry is missing.
 */
export function checkRequirements(requires, { root, capabilityDir, secrets = {}, flowProfiles = null } = {}) {
  let profiles = null;
  const context = {
    root,
    capabilityDir: capabilityDir || root,
    secrets,
    profiles: () => (profiles ??= listProfileInfos(flowProfiles)),
  };
  const missing = [];
  const optionalMissing = [];
  for (const raw of Array.isArray(requires) ? requires : []) {
    if (typeof raw === "string") continue;
    let req;
    try {
      req = normalizeRequirement(raw);
    } catch (error) {
      missing.push({ kind: String(raw?.kind ?? ""), name: raw?.name ?? "", reason: error.message });
      continue;
    }
    if (present(req, context)) continue;
    (req.optional ? optionalMissing : missing).push(req);
  }
  return { ready: missing.length === 0, missing, optionalMissing };
}

function describe(req) {
  const name = Array.isArray(req.name) ? req.name.join(" or ") : req.name;
  const parts = [`${req.kind} ${name}`];
  if (req.hint) parts.push(req.hint);
  if (req.doc) parts.push(`see ${req.doc}`);
  return parts.join(": ");
}

/** The error load() throws when required components are missing. */
export function capabilityUnavailableError(name, missing) {
  return new HostError(
    "HOST_CAPABILITY_UNAVAILABLE",
    `elevated capability ${JSON.stringify(name)} cannot start on this machine; missing: ${missing.map(describe).join("; ")}.`,
    { details: { name, missing } },
  );
}
