import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readLocalSecrets } from "../load-secrets.mjs";
import { HOST_PROJECT_ROOT, hostCachePath } from "./cache-paths.mjs";
import { attachHostCdp, listHostCdpTargets, openHostCdpPage } from "./cdp.mjs";
import { applyDeadlineGate } from "./turnstile.mjs";

export { HOST_PROJECT_ROOT };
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
  return path.join(elevatedLibraryDir(), normalizeElevatedName(name));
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
  if (!Array.isArray(requires)) throw new Error("elevated requires must be an array of strings.");
  return requires.map((item) => {
    const text = String(item ?? "").trim();
    if (!text) throw new Error("elevated requires entries must be non-empty strings.");
    return text;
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
    lines.push(`- \`${name}\` — ${usageLine}`);
  }
  return lines.length > 0 ? lines.join("\n") : "*(none)*";
}

export function applyElevatedCatalogToSkill(skillText, items = listElevatedCapabilities()) {
  const text = String(skillText ?? "");
  if (!text.includes(ELEVATED_CATALOG_TOKEN)) return text;
  return text.split(ELEVATED_CATALOG_TOKEN).join(renderElevatedCatalog(items));
}

export function storedSourceToRegisterable(source) {
  const text = String(source ?? "").trim();
  if (!text) throw new Error("elevated source must be a non-empty function expression.");
  return text.replace(/^export\s+default\s+/, "").trim();
}

function factoryModuleHref(file, instance = "") {
  const resolved = path.resolve(file);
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

export function listElevatedCapabilities() {
  const root = elevatedLibraryDir();
  if (!fs.existsSync(root)) return [];
  const names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const out = [];
  for (const name of names.sort()) {
    try {
      const meta = readMeta(name);
      out.push({
        name: meta.name || name,
        summary: String(meta.summary || ""),
        usageLine: String(meta.usageLine || "").trim(),
      });
    } catch {
      // skip corrupt entries
    }
  }
  return out;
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
  if (Array.isArray(meta.requires) && meta.requires.length > 0) payload.requires = meta.requires;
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
  const dir = itemDir(name);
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
  fs.writeFileSync(sourcePath(name), text);
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(metaPath(name), `${JSON.stringify({ name, summary, usageLine, requires }, null, 2)}\n`);
  fs.writeFileSync(docPath(name), doc.endsWith("\n") || doc === "" ? doc : `${doc}\n`);
  return { name, summary, usageLine };
}

export async function loadElevatedCapability(name, host, opts) {
  const key = normalizeElevatedName(name);
  const file = sourcePath(key);
  if (!fs.existsSync(file)) {
    throw new Error(`elevated capability ${JSON.stringify(key)} is not registered.`);
  }
  const factory = await importElevatedFactory(file, { instance: Date.now() + "-" + Math.random() });
  const { secrets } = readLocalSecrets();
  const cacheDir = elevatedCapabilityCacheDir(key);
  fs.mkdirSync(cacheDir, { recursive: true });
  const background = Object.freeze({
    host: Object.freeze({
      current() {
        // A retained capability may run in a later apply, but never borrow a
        // different flow's Host API or an apply that has already ended.
        const gate = applyDeadlineGate.getStore();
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
    deadline: Object.freeze({
      async runPaused(operation) {
        if (typeof operation !== "function") throw new TypeError("background.deadline.runPaused requires a function.");
        const gate = applyDeadlineGate.getStore();
        gate?.pauseDeadline?.();
        try { return await operation(); }
        finally { gate?.resumeDeadline?.(); }
      },
    }),
  });
  return factory({ host, background, secrets, cacheDir }, opts);
}

/**
 * @deprecated Host no longer exposes this destructive helper. Runtime refreshes
 * should call loadElevatedCapability() again; permanent removal is a direct
 * deletion of the registered capability directory.
 */
export function removeElevatedCapability(name) {
  const key = normalizeElevatedName(name);
  const dir = itemDir(key);
  if (!fs.existsSync(dir)) return { name: key, removed: false };
  fs.rmSync(dir, { recursive: true, force: true });
  return { name: key, removed: true };
}
