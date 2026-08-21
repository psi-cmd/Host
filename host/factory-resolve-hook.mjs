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

export async function resolve(specifier, context, nextResolve) {
  const bare =
    Boolean(specifier) &&
    !specifier.startsWith("node:") &&
    !specifier.startsWith("data:") &&
    !specifier.startsWith("file:") &&
    !specifier.startsWith(".") &&
    !path.isAbsolute(specifier) &&
    !/^[A-Za-z]:[\\/]/.test(specifier);
  if (!bare || !globalRoot) return nextResolve(specifier, context);

  const name = packageName(specifier);
  if (!hasPackage(globalRoot, name)) return nextResolve(specifier, context);

  const parentPath = parentFilePath(context.parentURL);
  if (parentPath && findLocalPackage(path.dirname(parentPath), name)) {
    return nextResolve(specifier, context);
  }

  const parentURL = pathToFileURL(path.join(globalRoot, "..", "host-factory-resolve-parent.mjs")).href;
  return nextResolve(specifier, { ...context, parentURL });
}
