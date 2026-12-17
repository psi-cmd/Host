import fs from "node:fs";
import { loadLocalSecrets } from "./load-secrets.mjs";
import { operatorPath } from "./operator-root.mjs";

loadLocalSecrets();

const PACKAGE = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
export const APP_NAME = PACKAGE.name;
export const APP_VERSION = PACKAGE.version;
export const MCP_PATH = "/mcp";

export const port = Number(process.env.PORT?.trim() || 10820);
export const host = process.env.HOST?.trim() || "::";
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
export const AUTH_COOKIE_NAME = "mcp_oauth_ok";
export const AUTH_COOKIE_TTL_MS = 10 * 60 * 1000;
export const NON_EXPIRING_TOKEN_EXPIRES_AT = 253402300799;
export const OAUTH_STORE_FILE =
  process.env.MCP_OAUTH_STORE_FILE ?? operatorPath("data", "oauth-store.json");

export const PAGE_BRIDGE_ENABLED = process.env.MCP_PAGE_BRIDGE_ENABLED !== "false";
export const PAGE_BRIDGE_HOST = process.env.MCP_PAGE_BRIDGE_HOST ?? "127.0.0.1";
export const PAGE_BRIDGE_PORT = Number(process.env.MCP_PAGE_BRIDGE_PORT ?? 8788);
export const PAGE_BRIDGE_JSON_LIMIT = process.env.MCP_PAGE_BRIDGE_JSON_LIMIT ?? "5mb";
export const PAGE_BRIDGE_ALLOWED_ORIGINS = (process.env.MCP_PAGE_BRIDGE_ALLOWED_ORIGINS ?? "https://chatgpt.com,https://chat.openai.com")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
export const PAGE_BRIDGE_LOG_ENABLED = process.env.MCP_PAGE_BRIDGE_LOG_ENABLED !== "false";
export const PAGE_BRIDGE_LOG_FILE =
  process.env.MCP_PAGE_BRIDGE_LOG_FILE ?? operatorPath("data", "page-bridge.log.jsonl");
export const PAGE_BRIDGE_LOG_PREVIEW_CHARS = Number(process.env.MCP_PAGE_BRIDGE_LOG_PREVIEW_CHARS ?? 1200);
export const MCP_HTTP_LOG_ENABLED = process.env.MCP_HTTP_LOG_ENABLED !== "false";
export const MCP_HTTP_LOG_CONSOLE = process.env.MCP_HTTP_LOG_CONSOLE !== "false";
export const MCP_HTTP_LOG_FILE =
  process.env.MCP_HTTP_LOG_FILE ?? operatorPath("data", "mcp-http.log.jsonl");
export const MCP_LOOPBACK_ENABLED = process.env.MCP_LOOPBACK_ENABLED !== "false";
export const MCP_LOOPBACK_HOST = process.env.MCP_LOOPBACK_HOST ?? "127.0.0.1";
export const MCP_LOOPBACK_PORT = Number(process.env.MCP_LOOPBACK_PORT ?? 8790);

export function describeError(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` Cause: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

export function envFlagEnabled(name) {
  return ["1", "true", "yes", "on"].includes(String(process.env[name] ?? "").trim().toLowerCase());
}

export function oauthSecuritySchemes(scopes) {
  return [{ type: "oauth2", scopes }];
}

export function toolMetaForScopes(scopes) {
  return {
    securitySchemes: oauthSecuritySchemes(scopes),
  };
}

