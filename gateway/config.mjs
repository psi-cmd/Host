import fs from "node:fs";
import { loadLocalSecrets } from "../shared/load-secrets.mjs";
import { operatorPath } from "../shared/operator-root.mjs";
import { parseLifetime } from "./oauth/lifetime.mjs";

loadLocalSecrets();

const PACKAGE = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const APP_NAME = PACKAGE.name;
export const APP_VERSION = PACKAGE.version;
export const MCP_PATH = "/mcp";

export const port = Number(process.env.PORT?.trim() || 10820);
// Loopback unless HOST says otherwise; see gateway/security/listen-guard.mjs.
export const host = process.env.HOST?.trim() || "127.0.0.1";
export const authEnabled = process.env.MCP_REQUIRE_AUTH !== "false";

// Every OAuth scope comes from a gateway_mcp mount, registered at runtime.
const extraKnownScopes = new Set();

export function registerMountScopes(scopes = []) {
  extraKnownScopes.clear();
  for (const scope of scopes) {
    const name = String(scope ?? "").trim();
    if (name) extraKnownScopes.add(name);
  }
}

export function getKnownScopes() {
  return [...extraKnownScopes];
}

export function splitScopeValues(values) {
  const rawValues = Array.isArray(values) ? values : [values];
  return rawValues
    .flatMap((value) => String(value ?? "").split(/[\s,]+/))
    .map((value) => value.trim())
    .filter(Boolean);
}

export function normalizeScopeList(scopes, { knownOnly = true } = {}) {
  const normalizedScopes = splitScopeValues(scopes);
  const known = new Set(getKnownScopes());
  const filteredScopes = knownOnly ? normalizedScopes.filter((scope) => known.has(scope)) : normalizedScopes;
  return [...new Set(filteredScopes)];
}

export const AUTH_PASSCODE = process.env.MCP_AUTH_PASSCODE ?? "";
// Reverse proxies in front of the gateway (see gateway/security/trust-proxy.mjs).
export const MCP_TRUST_PROXY = process.env.MCP_TRUST_PROXY ?? "";
export const PASSCODE_LIMIT_FAILURES = 5;
export const PASSCODE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const AUTH_COOKIE_NAME = "mcp_oauth_ok";
export const AUTH_COOKIE_TTL_MS = 10 * 60 * 1000;
export const NON_EXPIRING_TOKEN_EXPIRES_AT = 253402300799;
// OAuth access tokens expire after MCP_ACCESS_TOKEN_TTL and come with a refresh
// token, replaced on every use, that lapses after MCP_REFRESH_TOKEN_IDLE without
// use. "never" turns either off; access tokens that never expire get no refresh token.
export const ACCESS_TOKEN_TTL_SECONDS = parseLifetime(process.env.MCP_ACCESS_TOKEN_TTL, { name: "MCP_ACCESS_TOKEN_TTL", fallback: "1h" });
export const REFRESH_TOKEN_IDLE_SECONDS = parseLifetime(process.env.MCP_REFRESH_TOKEN_IDLE, { name: "MCP_REFRESH_TOKEN_IDLE", fallback: "30d" });
export const OAUTH_STORE_FILE =
  process.env.MCP_OAUTH_STORE_FILE ?? operatorPath("data", "oauth-store.json");

export const MCP_HTTP_LOG_ENABLED = process.env.MCP_HTTP_LOG_ENABLED !== "false";
export const MCP_HTTP_LOG_CONSOLE = process.env.MCP_HTTP_LOG_CONSOLE !== "false";
export const MCP_HTTP_LOG_FILE =
  process.env.MCP_HTTP_LOG_FILE ?? operatorPath("data", "mcp-http.log.jsonl");

export function describeError(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` Cause: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

export function oauthSecuritySchemes(scopes) {
  return [{ type: "oauth2", scopes }];
}

export function toolMetaForScopes(scopes) {
  return {
    securitySchemes: oauthSecuritySchemes(scopes),
  };
}

