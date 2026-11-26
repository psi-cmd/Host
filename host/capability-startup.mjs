import { pathToFileURL } from "node:url";
import { listElevatedStartupHooks, loadElevatedCapability } from "./elevated.mjs";
import { createHostApi } from "./runtime.mjs";

// Run each capability's declared startup module once after Host starts, e.g.
// to re-arm durable mail subscriptions without waiting for a flow to load it.
// load(host?) loads that capability, by default under an internal boot flow.
export async function runCapabilityStartupHooks({
  hooks = listElevatedStartupHooks(),
  load = loadElevatedCapability,
  importHook = (file) => import(pathToFileURL(file).href),
  onError = (name, error) => console.error(`[host] Startup of capability ${name} failed:`, error),
} = {}) {
  const result = { ran: [], failed: [] };
  for (const { name, file, cacheDir } of hooks) {
    try {
      const hook = (await importHook(file)).default;
      if (typeof hook !== "function") throw new Error(`startup module ${file} must export a default function.`);
      await hook({ name, cacheDir, load: (host = null) => load(name, host || createHostApi(`h-${name}-startup`)) });
      result.ran.push(name);
    } catch (error) {
      result.failed.push(name);
      onError(name, error);
    }
  }
  return result;
}
