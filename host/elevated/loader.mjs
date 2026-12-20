import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readLocalSecrets } from "../../shared/load-secrets.mjs";
import { HOST_PROJECT_ROOT, hostCachePath } from "../cache-paths.mjs";
import { attachHostCdp, listHostCdpTargets, openHostCdpPage } from "../automation/cdp.mjs";
import { createApplyBackground } from "../apply/effects.mjs";
import { applyContext } from "../apply/gate.mjs";
import { capabilityUnavailableError, checkRequirements, normalizeRequirement } from "./requires.mjs";

export { HOST_PROJECT_ROOT };
const idleProgress = Object.freeze(Object.assign(() => {}, { update() {} }));

export const DEFAULT_HOST_ELEVATED_DIR = path.join(HOST_PROJECT_ROOT, "host-elevated");
export const DEFAULT_HOST_ELEVATED_CACHE_DIR = hostCachePath("host-elevated");
export const ELEVATED_CATALOG_TOKEN = "{{elevated_catalog}}";
export const MAX_USAGE_LINE_CHARS = 240;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

let factoryHookRegistered = false;

export function npmGlobalRoot() {
  try {
    return execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
      windowsHide: true,
      shell: true,
    }).trim();
  } catch {
    return "";
  }
}

export function ensureFactoryModuleHook() {
  if (factoryHookRegistered) return;
  factoryHookRegistered = true;
  const globalRoot = npmGlobalRoot();
  register(new URL("./factory-resolve-hook.mjs", import.meta.url), import.meta.url, {
    data: { globalRoot },
  });
}

ensureFactoryModuleHook();

export function elevatedLibraryDir() {
  const raw = process.env.HOST_ELEVATED_DIR;
  if (raw != null && String(raw).trim() !== "") return path.resolve(String(raw).trim());
  return DEFAULT_HOST_ELEVATED_DIR;
}

// HOST_ELEVATED_PATH adds read-only capability directories (path.delimiter
// separated) searched after the primary one, so a deployment can keep its own
// capabilities beside a shared library. The first directory holding a name wins;
// register() always writes to the primary directory.
export function elevatedLibraryDirs() {
  const dirs = [elevatedLibraryDir()];
  for (const part of String(process.env.HOST_ELEVATED_PATH ?? "").split(path.delimiter)) {
    const text = part.trim();
    if (!text) continue;
    const dir = path.resolve(text);
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

export function elevatedCacheDir() {
  const raw = process.env.HOST_ELEVATED_CACHE_DIR;
  if (raw != null && String(raw).trim() !== "") return path.resolve(String(raw).trim());
  return DEFAULT_HOST_ELEVATED_CACHE_DIR;
}

export function normalizeElevatedName(name) {
  const text = String(name ?? "").trim();
  if (!NAME_RE.test(text)) {
    throw new Error(
      `elevated name must be 1-64 letters, digits, dot, underscore, or hyphen; got ${JSON.stringify(name)}`,
    );
  }
  return text;
}

function itemDir(name) {
  const key = normalizeElevatedName(name);
  for (const dir of elevatedLibraryDirs()) {
    const candidate = path.join(dir, key);
    if (fs.existsSync(path.join(candidate, "meta.json")) || fs.existsSync(path.join(candidate, "create.mjs"))) return candidate;
  }
  return path.join(elevatedLibraryDir(), key);
}

export function elevatedCapabilityCacheDir(name) {
  return path.join(elevatedCacheDir(), normalizeElevatedName(name));
}

function metaPath(name) {
  return path.join(itemDir(name), "meta.json");
}

function docPath(name) {
  return path.join(itemDir(name), "doc.md");
}

function sourcePath(name) {
  return path.join(itemDir(name), "create.mjs");
}

function readMeta(name) {
  const file = metaPath(name);
  if (!fs.existsSync(file)) throw new Error(`elevated capability ${JSON.stringify(name)} is not registered.`);
  const meta = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!meta || typeof meta !== "object") throw new Error(`elevated meta.json for ${JSON.stringify(name)} is invalid.`);
  return meta;
}

function normalizeRequires(requires) {
  if (requires == null) return [];
  if (!Array.isArray(requires)) throw new Error("elevated requires must be an array of strings or { kind, name } objects.");
  return requires.map(normalizeRequirement);
}

function requirementStatus(name, meta, secrets) {
  return checkRequirements(meta.requires, {
    root: HOST_PROJECT_ROOT,
    capabilityDir: itemDir(name),
    secrets: secrets ?? readLocalSecrets().secrets,
  });
}

export function normalizeUsageLine(value) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error("elevated usageLine must be a non-empty string.");
  if (/[\r\n]/.test(text)) throw new Error("elevated usageLine must be a single line.");
  if (text.length > MAX_USAGE_LINE_CHARS) {
    throw new Error(`elevated usageLine exceeds ${MAX_USAGE_LINE_CHARS} characters.`);
  }
  return text;
}

export function renderElevatedCatalog(items = []) {
  const lines = [];
  for (const item of items) {
    const name = String(item?.name || "").trim();
    const usageLine = String(item?.usageLine || "").trim();
    if (!name || !usageLine) continue;
    const missing = item.missing?.map(req => `${req.kind} ${[req.name].flat().join(" or ")}`).join(", ");
    lines.push(`- \`${name}\` — ${missing ? "unavailable (missing " + missing + ")" : usageLine}`);
  }
  return lines.length > 0 ? lines.join("\n") : "*(none)*";
}

// `{{elevated_catalog}}` lists every capability; `{{elevated_catalog:a,b}}`
// lists only the named ones, in that order.
const ELEVATED_CATALOG_PATTERN = /\{\{elevated_catalog(?::([^}]*))?\}\}/g;

export function applyElevatedCatalogToSkill(skillText, items = listElevatedCapabilities()) {
  const text = String(skillText ?? "");
  return text.replace(ELEVATED_CATALOG_PATTERN, (_token, names) => {
    if (names == null) return renderElevatedCatalog(items);
    const selected = names.split(",").map((name) => name.trim()).filter(Boolean);
    return renderElevatedCatalog(selected.map((name) => items.find((item) => item?.name === name)).filter(Boolean));
  });
}

export function storedSourceToRegisterable(source) {
  const text = String(source ?? "").trim();
  if (!text) throw new Error("elevated source must be a non-empty function expression.");
  return text.replace(/^export\s+default\s+/, "").trim();
}

function factoryModuleHref(file, instance = "") {
  // Match Node's resolved child URLs even through aliases such as macOS /var.
  const resolved = instance ? fs.realpathSync.native(file) : path.resolve(file);
  const stat = fs.statSync(resolved);
  const url = pathToFileURL(resolved);
  url.searchParams.set("v", stat.mtimeMs + "-" + stat.size);
  if (instance) {
    url.searchParams.set("host-elevated-instance", String(instance));
    url.searchParams.set("host-elevated-root", pathToFileURL(path.dirname(resolved) + path.sep).href);
  }
  return url.href;
}

export async function importElevatedFactory(file, { instance = "" } = {}) {
  const mod = await import(factoryModuleHref(file, instance));
  const factory = mod?.default;
  if (typeof factory !== "function") {
    throw new Error("elevated source must evaluate to a function.");
  }
  return factory;
}

// README telemetry also renders the catalog on every apply. Check static
// prerequisites once per installation and declaration, never transient profiles.
const manualRequirements = new Map();

export function listElevatedCapabilities({ check = false } = {}) {
  const names = new Set();
  for (const root of elevatedLibraryDirs()) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) names.add(entry.name);
  }
  const out = [];
  let secrets = null;
  for (const name of [...names].sort()) {
    try {
      const meta = readMeta(name);
      const row = {
        name: meta.name || name,
        summary: String(meta.summary || ""),
        usageLine: String(meta.usageLine || "").trim(),
        ...(meta.selfProvider === true ? { selfProvider: true } : {}),
      };
      if (check && Array.isArray(meta.requires) && meta.requires.length) {
        const manual = check === "manual";
        const requires = manual ? meta.requires.filter(req => req?.kind && !req.optional && req.kind !== "profile") : meta.requires;
        const key = manual && itemDir(name);
        const signature = manual && JSON.stringify(requires);
        const cached = manual && manualRequirements.get(key);
        let status;
        if (cached && cached.signature === signature) {
          status = cached.status;
        } else {
          secrets ??= readLocalSecrets().secrets;
          status = requirementStatus(name, { requires }, secrets);
          if (manual) manualRequirements.set(key, { signature, status });
        }
        if (!status.ready) Object.assign(row, { ready: false, missing: status.missing });
      }
      out.push(row);
    } catch {
      // skip corrupt entries
    }
  }
  return out;
}

// meta.json "selfProvider": true marks a Host Self provider. The kernel
// persists its binding and, after restart, calls its restoreSelf(saved).
export function isSelfProviderCapability(name) {
  try { return readMeta(normalizeElevatedName(name)).selfProvider === true; }
  catch { return false; }
}

// meta.json "startup": "<file>.mjs" names a module whose default export Host
// calls once after process start with { name, cacheDir, load(host?) }.
export function listElevatedStartupHooks() {
  const hooks = [];
  for (const { name } of listElevatedCapabilities()) {
    let meta;
    try { meta = readMeta(name); } catch { continue; }
    if (typeof meta.startup !== "string" || !meta.startup.trim()) continue;
    const file = path.resolve(itemDir(name), meta.startup);
    if (path.dirname(file) !== path.resolve(itemDir(name))) throw new Error(`elevated startup for ${JSON.stringify(name)} must be a file in its folder.`);
    hooks.push({ name, file, cacheDir: elevatedCapabilityCacheDir(name) });
  }
  return hooks;
}

export function readElevatedDoc(name) {
  const key = normalizeElevatedName(name);
  const meta = readMeta(key);
  const doc = fs.existsSync(docPath(key)) ? fs.readFileSync(docPath(key), "utf8") : "";
  const payload = {
    name: meta.name || key,
    summary: String(meta.summary || ""),
    usageLine: String(meta.usageLine || "").trim(),
    doc,
  };
  if (Array.isArray(meta.requires) && meta.requires.length > 0) {
    payload.requires = meta.requires;
    const status = requirementStatus(key, meta);
    if (status.missing.length) payload.missing = status.missing;
    if (status.optionalMissing.length) payload.optionalMissing = status.optionalMissing;
  }
  return payload;
}

export function readElevatedSource(name) {
  const key = normalizeElevatedName(name);
  const meta = readMeta(key);
  const file = sourcePath(key);
  if (!fs.existsSync(file)) {
    throw new Error(`elevated capability ${JSON.stringify(key)} has no source.`);
  }
  return { name: meta.name || key, source: storedSourceToRegisterable(fs.readFileSync(file, "utf8")) };
}

export async function registerElevatedCapability(input = {}) {
  const bag = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const name = normalizeElevatedName(bag.name);
  const summary = String(bag.summary ?? "").trim();
  if (!summary) throw new Error("elevated summary must be a non-empty string.");
  const usageLine = normalizeUsageLine(bag.usageLine);
  const doc = String(bag.doc ?? "");
  const source = String(bag.source ?? "").trim();
  if (!source) throw new Error("elevated source must be a non-empty function expression.");
  const requires = normalizeRequires(bag.requires);
  const dir = path.join(elevatedLibraryDir(), name);
  fs.mkdirSync(dir, { recursive: true });
  const body = source.startsWith("export default") ? source : `export default ${source}`;
  const text = body.endsWith("\n") ? body : `${body}\n`;
  const tmp = path.join(dir, `.create.${process.pid}.${Date.now()}.mjs`);
  fs.writeFileSync(tmp, text);
  try {
    await importElevatedFactory(tmp);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  fs.writeFileSync(path.join(dir, "create.mjs"), text);
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(path.join(dir, "meta.json"), `${JSON.stringify({ name, summary, usageLine, requires }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "doc.md"), doc.endsWith("\n") || doc === "" ? doc : `${doc}\n`);
  return { name, summary, usageLine };
}

export async function loadElevatedCapability(name, host, opts) {
  const key = normalizeElevatedName(name);
  const file = sourcePath(key);
  if (!fs.existsSync(file)) {
    throw new Error(`elevated capability ${JSON.stringify(key)} is not registered.`);
  }
  const { secrets } = readLocalSecrets();
  const meta = fs.existsSync(metaPath(key)) ? readMeta(key) : {};
  const status = requirementStatus(key, meta, secrets);
  if (!status.ready) throw capabilityUnavailableError(key, status.missing);
  const factory = await importElevatedFactory(file, { instance: Date.now() + "-" + Math.random() });
  const cacheDir = elevatedCapabilityCacheDir(key);
  fs.mkdirSync(cacheDir, { recursive: true });
  const executionGate = () => {
    const store = applyContext.getStore();
    const gate = store?.applyGate;
    if (store?.flowId !== host.id || !gate?.active || !gate.execution) return null;
    return gate;
  };
  const background = Object.freeze({
    host: Object.freeze({
      current() {
        // A retained capability may run in a later apply, but never borrow a
        // different flow's Host API or an apply that has already ended.
        const gate = applyContext.getStore();
        return gate?.flowId === host.id && gate.applyGate?.active && gate.hostApi
          ? gate.hostApi
          : host;
      },
    }),
    cdp: Object.freeze({
      list: (cdpOpts = {}) => listHostCdpTargets(cdpOpts),
      attach: (cdpOpts = {}) => attachHostCdp(cdpOpts),
      newPage: (url, cdpOpts = {}) => openHostCdpPage(url, cdpOpts),
    }),
    apply: createApplyBackground(host.id),
    execution: Object.freeze({
      current() {
        const gate = executionGate();
        if (!gate) return null;
        const { id, signal } = gate.execution;
        return { id, signal, progress: gate.trace.captureProgress() ?? idleProgress };
      },
      progress(fields = {}) {
        const report = executionGate()?.trace.captureProgress() ?? idleProgress;
        report({ done: 0, ...fields });
        return report;
      },
    }),
  });
  return factory({ host, background, secrets, cacheDir }, opts);
}

