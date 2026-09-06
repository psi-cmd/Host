import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOST_PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_HOST_CACHE_DIR = path.join(HOST_PROJECT_ROOT, ".cache");

export function hostCachePath(...parts) {
  return path.join(DEFAULT_HOST_CACHE_DIR, ...parts);
}
