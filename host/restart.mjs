import { HostError } from "./errors.mjs";

// host.restart(): the Host MCP server exits shortly after the current reply,
// and whatever launched it starts a fresh process. Under the gateway that is
// its ensure.restart; a client that started Host itself has to reconnect.
// Use it after changing Host's own code. Every flow's in-process state
// (host.ns, consoles, sessions) is lost.

const RESTART_DELAY_MS = 500;
let restartHandler = null;
let pending = null;

/** Called once by the stdio MCP server with its shutdown function. */
export function setHostRestartHandler(handler) {
  restartHandler = typeof handler === "function" ? handler : null;
}

export function requestHostRestart() {
  if (!restartHandler) {
    throw new HostError("HOST_RESTART_UNAVAILABLE", "host.restart() works only inside the Host MCP server.");
  }
  if (!pending) {
    const run = restartHandler;
    pending = setTimeout(() => void run(), RESTART_DELAY_MS);
  }
  return { restarting: true, afterMs: RESTART_DELAY_MS };
}
