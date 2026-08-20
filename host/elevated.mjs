import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

export const DEFAULT_HOST_ELEVATED_DIR = path.join(os.homedir(), ".cache", "host-elevated");
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function elevatedLibraryDir() {
  const raw = process.env.HOST_ELEVATED_DIR;
  if (raw != null && String(raw).trim() !== "") return path.resolve(String(raw).trim());
  return DEFAULT_HOST_ELEVATED_DIR;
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

export function storedSourceToRegisterable(source) {
  const text = String(source ?? "").trim();
  if (!text) throw new Error("elevated source must be a non-empty function expression.");
  return text.replace(/^export\s+default\s+/, "").trim();
}

export function sourceToExpression(source) {
  return `(${storedSourceToRegisterable(source)})`;
}

export function compileElevatedFactory(source, sandbox) {
  const expr = sourceToExpression(source);
  const factory = vm.runInContext(expr, sandbox);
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
      out.push({ name: meta.name || name, summary: String(meta.summary || "") });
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
  const payload = { name: meta.name || key, summary: String(meta.summary || ""), doc };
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

export function registerElevatedCapability(input = {}, sandbox) {
  const bag = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const name = normalizeElevatedName(bag.name);
  const summary = String(bag.summary ?? "").trim();
  if (!summary) throw new Error("elevated summary must be a non-empty string.");
  const doc = String(bag.doc ?? "");
  const source = String(bag.source ?? "").trim();
  compileElevatedFactory(source, sandbox);
  const requires = normalizeRequires(bag.requires);
  const dir = itemDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(metaPath(name), `${JSON.stringify({ name, summary, requires }, null, 2)}\n`);
  fs.writeFileSync(docPath(name), doc.endsWith("\n") || doc === "" ? doc : `${doc}\n`);
  const body = source.startsWith("export default") ? source : `export default ${source}`;
  fs.writeFileSync(sourcePath(name), body.endsWith("\n") ? body : `${body}\n`);
  return { name, summary };
}

export async function loadElevatedCapability(name, host, opts, sandbox) {
  const key = normalizeElevatedName(name);
  const source = fs.readFileSync(sourcePath(key), "utf8");
  const factory = compileElevatedFactory(source, sandbox);
  return factory({ host }, opts);
}

export function removeElevatedCapability(name) {
  const key = normalizeElevatedName(name);
  const dir = itemDir(key);
  if (!fs.existsSync(dir)) return { name: key, removed: false };
  fs.rmSync(dir, { recursive: true, force: true });
  return { name: key, removed: true };
}
