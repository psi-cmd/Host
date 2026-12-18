import path from "node:path";
import { fileURLToPath } from "node:url";

// The package root holds this installation's source (host/, gateway/, skills/).
// The operator root holds one deployment's own files: secrets.env,
// gateway_mcp.json, host_mcp.json, data/, .cache/ and the default capability
// directory. It is the package root unless HOST_HOME names another directory,
// so a separate deployment repository can run this package unchanged.
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function resolveOperatorRoot(env = process.env) {
  const raw = env.HOST_HOME;
  return raw != null && String(raw).trim() !== "" ? path.resolve(String(raw).trim()) : PACKAGE_ROOT;
}

export const OPERATOR_ROOT = resolveOperatorRoot();

export function operatorPath(...parts) {
  return path.join(OPERATOR_ROOT, ...parts);
}
