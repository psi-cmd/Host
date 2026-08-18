import { fileURLToPath } from "node:url";
import { ARTICLE_CONTENT_SCOPE, ARTICLE_PDF_SCOPE } from "zotero-pdf-downloader";

export { ARTICLE_CONTENT_SCOPE, ARTICLE_PDF_SCOPE };

export const APP_NAME = "chatgpt-tools-app";
export const APP_VERSION = "0.1.0";
export const MCP_PATH = "/mcp";

export const port = Number(process.env.PORT ?? 8787);
export const host = process.env.HOST ?? "0.0.0.0";
export const authEnabled = process.env.MCP_REQUIRE_AUTH !== "false";

export const SUBTITLES_SCOPE = "subtitle";
export const LEGACY_SUBTITLES_SCOPE = "youtube.subtitles";
export const WSL_SHELL_SCOPE = "wsl.shell";
export const WSL_SHELL_CONTROL_SCOPE = "wsl.shell.control";
export const READ_SCOPE = "read";
export const GOOGLE_SCHOLAR_LAB_SCOPE = "google_scholar_lab";
/** Builtin scopes only; local_mcp mount scopes are registered separately at runtime. */
export const BUILTIN_OAUTH_SCOPES = [
  SUBTITLES_SCOPE,
  WSL_SHELL_SCOPE,
  WSL_SHELL_CONTROL_SCOPE,
  READ_SCOPE,
  GOOGLE_SCHOLAR_LAB_SCOPE,
  ARTICLE_PDF_SCOPE,
  ARTICLE_CONTENT_SCOPE,
];
/** @deprecated Prefer BUILTIN_OAUTH_SCOPES or getKnownScopes(); kept as builtin list for compatibility. */
export const OAUTH_SCOPES = BUILTIN_OAUTH_SCOPES;
export const ACCEPTED_SCOPE_ALIASES = {
  [SUBTITLES_SCOPE]: [SUBTITLES_SCOPE, LEGACY_SUBTITLES_SCOPE],
  [WSL_SHELL_SCOPE]: [WSL_SHELL_SCOPE],
  [WSL_SHELL_CONTROL_SCOPE]: [WSL_SHELL_CONTROL_SCOPE],
  [READ_SCOPE]: [READ_SCOPE],
  [GOOGLE_SCHOLAR_LAB_SCOPE]: [GOOGLE_SCHOLAR_LAB_SCOPE],
  [ARTICLE_PDF_SCOPE]: [ARTICLE_PDF_SCOPE],
  [ARTICLE_CONTENT_SCOPE]: [ARTICLE_CONTENT_SCOPE],
};

const extraKnownScopes = new Set();

export function registerMountScopes(scopes = []) {
  extraKnownScopes.clear();
  for (const scope of scopes) {
    const name = String(scope ?? "").trim();
    if (name) extraKnownScopes.add(name);
  }
}

export function getMountScopes() {
  return [...extraKnownScopes];
}

export function getKnownScopes() {
  return [...BUILTIN_OAUTH_SCOPES, ...extraKnownScopes];
}

export function isBuiltinScopeName(scope) {
  const raw = String(scope ?? "").trim();
  if (!raw) return false;
  if (BUILTIN_OAUTH_SCOPES.includes(raw)) return true;
  const canonical = canonicalScopeName(raw);
  if (BUILTIN_OAUTH_SCOPES.includes(canonical)) return true;
  for (const aliases of Object.values(ACCEPTED_SCOPE_ALIASES)) {
    if (aliases.includes(raw)) return true;
  }
  return false;
}

export function splitScopeValues(values) {
  const rawValues = Array.isArray(values) ? values : [values];
  return rawValues
    .flatMap((value) => String(value ?? "").split(/[\s,]+/))
    .map((value) => value.trim())
    .filter(Boolean);
}

export function canonicalScopeName(scope) {
  for (const [canonicalScope, acceptedScopes] of Object.entries(ACCEPTED_SCOPE_ALIASES)) {
    if (canonicalScope === scope || acceptedScopes.includes(scope)) return canonicalScope;
  }
  return scope;
}

export function normalizeScopeList(scopes, { knownOnly = true } = {}) {
  const normalizedScopes = splitScopeValues(scopes).map(canonicalScopeName);
  const known = new Set(getKnownScopes());
  const filteredScopes = knownOnly ? normalizedScopes.filter((scope) => known.has(scope)) : normalizedScopes;
  return [...new Set(filteredScopes)];
}

export const DEFAULT_AUTH_PASSCODE = "ctapp-2026-05-private-passcode-8f43c4b7348d4f1db6323b2a6d68d63a";
export const AUTH_PASSCODE = process.env.MCP_AUTH_PASSCODE ?? DEFAULT_AUTH_PASSCODE;
export const AUTH_COOKIE_NAME = "mcp_oauth_ok";
export const AUTH_COOKIE_TTL_MS = 10 * 60 * 1000;
export const NON_EXPIRING_TOKEN_EXPIRES_AT = 253402300799;
export const OAUTH_STORE_FILE =
  process.env.MCP_OAUTH_STORE_FILE ?? fileURLToPath(new URL("./data/oauth-store.json", import.meta.url));

export const WSL_DISTRO = process.env.MCP_WSL_DISTRO ?? "debian";
/** True when MCP_WSL_DISTRO selects the native Windows PowerShell backend instead of WSL. */
export const IS_WINDOWS_SHELL_BACKEND = /^(windows|win32|powershell|pwsh)$/i.test(
  String(WSL_DISTRO).trim(),
);
export const POWERSHELL_EXE = process.env.MCP_POWERSHELL_EXE ?? "powershell.exe";
export const WSL_USER =
  process.env.MCP_WSL_USER ??
  (IS_WINDOWS_SHELL_BACKEND ? process.env.USERNAME || process.env.USER || "Windows" : "psi-cmd");
export const WSL_COMMAND_TIMEOUT_MS = Number(process.env.MCP_WSL_COMMAND_TIMEOUT_MS ?? 30000);
export const WSL_MAX_COMMAND_TIMEOUT_MS = Number(process.env.MCP_WSL_MAX_COMMAND_TIMEOUT_MS ?? 300000);
export const WSL_MAX_OUTPUT_CHARS = Number(process.env.MCP_WSL_MAX_OUTPUT_CHARS ?? 20000);
export const WSL_MAX_SHELL_SESSIONS = Number(
  process.env.MCP_WSL_MAX_SHELL_SESSIONS ?? process.env.MCP_WSL_MAX_SESSIONS ?? 10,
);
export const WSL_MAX_PTY_SESSIONS = Number(
  process.env.MCP_WSL_MAX_PTY_SESSIONS ?? process.env.MCP_WSL_MAX_SESSIONS ?? 10,
);
export const WSL_PTY_DEFAULT_COLS = Number(process.env.MCP_WSL_PTY_COLS ?? 100);
export const WSL_PTY_DEFAULT_ROWS = Number(process.env.MCP_WSL_PTY_ROWS ?? 30);
export const WSL_PTY_READ_TIMEOUT_MS = Number(process.env.MCP_WSL_PTY_READ_TIMEOUT_MS ?? 3000);
export const WSL_PTY_IDLE_MS = Number(process.env.MCP_WSL_PTY_IDLE_MS ?? 300);
export const WSL_PTY_MAX_BUFFER_CHARS = Number(process.env.MCP_WSL_PTY_MAX_BUFFER_CHARS ?? 0);
export const WSL_FULL_ACCESS =
  envFlagEnabled("MCP_WSL_FULL_ACCESS") ||
  process.argv.slice(2).some((arg) => arg === "--wsl-full-access" || arg === "--full-access");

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
  process.env.MCP_PAGE_BRIDGE_LOG_FILE ?? fileURLToPath(new URL("./data/page-bridge.log.jsonl", import.meta.url));
export const PAGE_BRIDGE_LOG_PREVIEW_CHARS = Number(process.env.MCP_PAGE_BRIDGE_LOG_PREVIEW_CHARS ?? 1200);
export const MCP_HTTP_LOG_ENABLED = process.env.MCP_HTTP_LOG_ENABLED !== "false";
export const MCP_HTTP_LOG_CONSOLE = process.env.MCP_HTTP_LOG_CONSOLE !== "false";
export const MCP_HTTP_LOG_FILE =
  process.env.MCP_HTTP_LOG_FILE ?? fileURLToPath(new URL("./data/mcp-http.log.jsonl", import.meta.url));
export const WSL_SHELL_BRIDGE_MAX_BUFFER_CHARS = Number(process.env.MCP_WSL_SHELL_BRIDGE_MAX_BUFFER_CHARS ?? 0);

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

export function wslToolAnnotations({ readOnly = false } = {}) {
  return { readOnlyHint: WSL_FULL_ACCESS || readOnly };
}
