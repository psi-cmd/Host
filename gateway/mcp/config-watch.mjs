import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function contentDigest(filePath) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch (error) {
    if (error?.code === "ENOENT") return "missing";
    throw error;
  }
}

/**
 * Apply gateway_mcp.json when it changes: a save takes effect without a
 * request to the gateway. The directory is watched, so editors that replace
 * the file and a file created or deleted later are seen too. Events are
 * debounced and a write that leaves the bytes unchanged is ignored.
 * Returns { close() }.
 */
export function watchGatewayMcpConfig({ filePath, reload, onReload = () => {}, onError = () => {}, debounceMs = 300 }) {
  const resolved = path.resolve(filePath);
  const name = path.basename(resolved);
  let applied = contentDigest(resolved);
  let timer = null;
  let running = Promise.resolve();

  const check = () => {
    timer = null;
    running = running.then(async () => {
      let digest;
      try {
        digest = contentDigest(resolved);
      } catch (error) {
        onError(error);
        return;
      }
      if (digest === applied) return;
      applied = digest;
      try {
        onReload(await reload());
      } catch (error) {
        onError(error);
      }
    });
  };

  let watcher;
  try {
    watcher = fs.watch(path.dirname(resolved), (_event, changed) => {
      if (changed && changed !== name) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, debounceMs);
    });
    watcher.on("error", onError);
  } catch (error) {
    onError(error);
    return { close() {}, settled: () => running };
  }
  return {
    close() {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
    settled: () => running,
  };
}
