import path from "node:path";
import { OPERATOR_ROOT } from "../shared/operator-root.mjs";

// Deployment-owned paths resolve against the operator root (HOST_HOME).
export const HOST_PROJECT_ROOT = OPERATOR_ROOT;
export const DEFAULT_HOST_CACHE_DIR = path.join(HOST_PROJECT_ROOT, ".cache");

export function hostCachePath(...parts) {
  return path.join(DEFAULT_HOST_CACHE_DIR, ...parts);
}
