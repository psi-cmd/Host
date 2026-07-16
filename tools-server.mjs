import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ACCEPTED_SCOPE_ALIASES,
  APP_NAME,
  APP_VERSION,
  authEnabled,
  normalizeScopeList,
} from "./config.mjs";
import { registerSubtitleTools, SUBTITLE_TOOL_REQUIRED_SCOPES } from "./subtitle-tools.mjs";
import { registerWslTools, WSL_TOOL_REQUIRED_SCOPES } from "./wsl-tools.mjs";

export const TOOL_REQUIRED_SCOPES = {
  ...SUBTITLE_TOOL_REQUIRED_SCOPES,
  ...WSL_TOOL_REQUIRED_SCOPES,
};

export function normalizeExposedScopes(scopes) {
  return new Set(normalizeScopeList(scopes));
}

function skippedToolRegistration() {
  return {
    enabled: false,
    enable() {},
    disable() {},
    update() {},
    remove() {},
  };
}

function createScopedToolRegistration(server, exposedScopes) {
  const allowedScopes = normalizeExposedScopes(exposedScopes);

  return {
    registerTool(name, config, handler) {
      const requiredScope = TOOL_REQUIRED_SCOPES[name];
      if (!requiredScope || !allowedScopes.has(requiredScope)) return skippedToolRegistration();
      return server.registerTool(name, config, handler);
    },
  };
}

export function requireToolScope(extra, scope, { enabled = authEnabled } = {}) {
  if (!enabled) return;

  const grantedScopes = Array.isArray(extra?.authInfo?.scopes) ? extra.authInfo.scopes : [];
  const acceptedScopes = ACCEPTED_SCOPE_ALIASES[scope] ?? [scope];
  if (acceptedScopes.some((acceptedScope) => grantedScopes.includes(acceptedScope))) return;

  throw new Error(
    `OAuth token is missing required scope "${scope}". Reconnect this ChatGPT app and enable that scope.`,
  );
}

export function missingToolScopeForMcpBody(body, grantedScopes = []) {
  const messages = Array.isArray(body) ? body : [body];

  for (const message of messages) {
    if (!message || message.method !== "tools/call") continue;
    const toolName = message.params?.name;
    const requiredScope = TOOL_REQUIRED_SCOPES[toolName];
    const acceptedScopes = ACCEPTED_SCOPE_ALIASES[requiredScope] ?? [requiredScope];
    if (requiredScope && !acceptedScopes.some((acceptedScope) => grantedScopes.includes(acceptedScope))) {
      return requiredScope;
    }
  }

  return "";
}

export function createToolsServer({ enabledAuth = authEnabled, exposedScopes = [] } = {}) {
  const server = new McpServer({ name: APP_NAME, version: APP_VERSION });
  const toolRegistration = createScopedToolRegistration(server, exposedScopes);
  const scopedRequireToolScope = (extra, scope) => requireToolScope(extra, scope, { enabled: enabledAuth });

  registerSubtitleTools(toolRegistration, { requireToolScope: scopedRequireToolScope });
  registerWslTools(toolRegistration, { requireToolScope: scopedRequireToolScope });
  server.setToolRequestHandlers?.();

  return server;
}
