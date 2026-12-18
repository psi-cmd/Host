import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let globalRoot = "";

export function initialize(data) {
  globalRoot = String(data?.globalRoot || "").trim();
}

function packageName(specifier) {
  const text = String(specifier || "");
  if (!text || text.startsWith("@") && !text.includes("/")) return "";
  if (text.startsWith("@")) return text.split("/").slice(0, 2).join("/");
  return text.split("/")[0];
}

function hasPackage(dir, name) {
  return Boolean(name) && fs.existsSync(path.join(dir, name, "package.json"));
}

function findLocalPackage(fromDir, name) {
  let dir = fromDir;
  while (dir) {
    if (hasPackage(path.join(dir, "node_modules"), name)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

function parentFilePath(parentURL) {
  if (!parentURL) return "";
  try {
    return fileURLToPath(new URL(parentURL));
  } catch {
    return "";
  }
}

const ELEVATED_INSTANCE_PARAM = "host-elevated-instance";
const ELEVATED_ROOT_PARAM = "host-elevated-root";

function elevatedGraphContext(parentURL) {
  if (!parentURL) return null;
  try {
    const parent = new URL(parentURL);
    const instance = parent.searchParams.get(ELEVATED_INSTANCE_PARAM);
    const rootHref = parent.searchParams.get(ELEVATED_ROOT_PARAM);
    if (!instance || !rootHref) return null;
    const root = new URL(rootHref);
    if (root.protocol !== "file:") return null;
    return { instance, rootHref: root.href, rootPath: fileURLToPath(root) };
  } catch {
    return null;
  }
}

function withElevatedGraphInstance(resolved, parentURL) {
  const graph = elevatedGraphContext(parentURL);
  if (!graph || !resolved?.url) return resolved;
  let child;
  try { child = new URL(resolved.url); } catch { return resolved; }
  if (child.protocol !== "file:") return resolved;
  let childPath;
  try { childPath = fileURLToPath(child); } catch { return resolved; }
  const relative = path.relative(graph.rootPath, childPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return resolved;
  child.searchParams.set(ELEVATED_INSTANCE_PARAM, graph.instance);
  child.searchParams.set(ELEVATED_ROOT_PARAM, graph.rootHref);
  return { ...resolved, url: child.href };
}

export async function resolve(specifier, context, nextResolve) {
  const bare =
    Boolean(specifier) &&
    !specifier.startsWith("node:") &&
    !specifier.startsWith("data:") &&
    !specifier.startsWith("file:") &&
    !specifier.startsWith(".") &&
    !path.isAbsolute(specifier) &&
    !/^[A-Za-z]:[\/]/.test(specifier);

  let resolved;
  if (bare && globalRoot) {
    const name = packageName(specifier);
    const parentPath = parentFilePath(context.parentURL);
    if (hasPackage(globalRoot, name) && !(parentPath && findLocalPackage(path.dirname(parentPath), name))) {
      const parentURL = pathToFileURL(path.join(globalRoot, "..", "host-factory-resolve-parent.mjs")).href;
      resolved = await nextResolve(specifier, { ...context, parentURL });
    }
  }
  if (!resolved) resolved = await nextResolve(specifier, context);
  return withElevatedGraphInstance(resolved, context.parentURL);
}
