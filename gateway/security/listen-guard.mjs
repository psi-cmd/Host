import net from "node:net";

// The gateway hands out tokens that run code as the Host account. These checks
// keep a configuration that is reachable from other machines from starting
// without a passcode, so an exposure has to be chosen, not stumbled into.

/** True for a host name or address that only this machine can reach. */
export function isLoopbackHost(value) {
  const text = String(value ?? "").trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (text === "localhost" || text === "::1") return true;
  const v4 = text.startsWith("::ffff:") ? text.slice("::ffff:".length) : text;
  return net.isIPv4(v4) && v4.startsWith("127.");
}

/**
 * Reasons this listener configuration would let another machine reach Host
 * without a passcode. Empty means the gateway may start.
 */
export function unsafeListenReasons({ host, authEnabled, passcode, publicOrigin, loopbackEnabled, loopbackHost }) {
  const reasons = [];
  const exposure = [];
  if (!isLoopbackHost(host)) exposure.push(`HOST=${host} listens beyond this machine`);
  const originHost = publicOrigin ? new URL(publicOrigin).hostname : "";
  if (originHost && !isLoopbackHost(originHost)) exposure.push(`MCP_PUBLIC_ORIGIN names ${originHost}`);
  if (exposure.length > 0) {
    const where = exposure.join(" and ");
    if (!authEnabled) {
      reasons.push(`${where}, but MCP_REQUIRE_AUTH=false turns authentication off. Turn it off only on a loopback HOST with no public origin.`);
    } else if (!String(passcode ?? "")) {
      reasons.push(`${where}, but MCP_AUTH_PASSCODE is empty, so anyone who reaches the port could authorize a client and run code as this account. Set a long random MCP_AUTH_PASSCODE (see docs/operations.md).`);
    }
  }
  if (loopbackEnabled && !isLoopbackHost(loopbackHost)) {
    reasons.push(`MCP_LOOPBACK_HOST=${loopbackHost} is not a loopback address, and that listener has no authentication. Keep it on 127.0.0.1 or set MCP_LOOPBACK_ENABLED=false.`);
  }
  return reasons;
}
