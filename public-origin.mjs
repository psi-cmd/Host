const LEGACY_PUBLIC_URL_KEYS = Object.freeze([
  "MCP_SERVER_URL",
  "MCP_PUBLIC_URL",
  "MCP_OAUTH_ISSUER_URL",
]);

export function normalizePublicOrigin(value) {
  const url = new URL(String(value));
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MCP public origin must use http:// or https://");
  }
  if (url.username || url.password) {
    throw new Error("MCP public origin must not contain credentials");
  }
  if (/[{}]/.test(url.hostname)) {
    throw new Error("MCP public origin contains an invalid hostname");
  }
  return new URL(`${url.protocol}//${url.host}/`);
}

export function resolvePublicOrigin({ env = process.env, fallbackOrigin = null } = {}) {
  let configured = env.MCP_PUBLIC_ORIGIN;
  if (!configured) {
    for (const key of LEGACY_PUBLIC_URL_KEYS) {
      if (env[key]) {
        configured = env[key];
        break;
      }
    }
  }
  if (!configured) configured = fallbackOrigin;
  return configured ? normalizePublicOrigin(configured) : null;
}
