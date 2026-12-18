import proxyaddr from "proxy-addr";

// MCP_TRUST_PROXY names the reverse proxies in front of the gateway, so that
// Express (req.ip) and the passcode limit see the real client address taken
// from X-Forwarded-For instead of the proxy's. Empty means no proxy is trusted
// and the connecting address is the client. Values are a comma-separated list
// of what Express's "trust proxy" accepts (loopback, linklocal, uniquelocal,
// IP addresses, CIDR ranges) plus "cloudflare" for Cloudflare's published
// ranges, for a gateway reached directly through Cloudflare's proxy. A local
// cloudflared tunnel or nginx is "loopback".

// https://www.cloudflare.com/ips-v4 and /ips-v6 (checked 2026-08-26).
export const CLOUDFLARE_PROXY_CIDRS = Object.freeze([
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
]);

/** The Express "trust proxy" value for an MCP_TRUST_PROXY setting; throws on an invalid entry. */
export function trustProxySetting(value) {
  const entries = String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .flatMap((entry) => (entry.toLowerCase() === "cloudflare" ? CLOUDFLARE_PROXY_CIDRS : [entry]));
  if (entries.length === 0) return false;
  try {
    proxyaddr.compile(entries);
  } catch (error) {
    throw new Error(`MCP_TRUST_PROXY: ${error.message}`, { cause: error });
  }
  return entries;
}
