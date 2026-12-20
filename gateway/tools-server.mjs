import { Server } from "@modelcontextprotocol/server";
import { hostIcons } from "../shared/host-brand.mjs";
import { mcpTelemetryOptions } from "../shared/telemetry.mjs";
import {
  APP_NAME,
  APP_VERSION,
  authEnabled,
  normalizeScopeList,
} from "./config.mjs";
import {
  callGatewayToolInScopes,
  gatewayToolRequiresScope,
  getInstructionsForExposedScopes,
  listGatewayTools,
} from "./mcp/gateway.mjs";

export function normalizeExposedScopes(scopes) {
  return new Set(normalizeScopeList(scopes));
}

/** ctx is the request context of a tools/call handler; its HTTP auth carries the token's scopes. */
export function requireToolScope(ctx, scope, { enabled = authEnabled } = {}) {
  if (!enabled) return;

  const authInfo = ctx?.http?.authInfo ?? ctx?.authInfo;
  const grantedScopes = Array.isArray(authInfo?.scopes) ? authInfo.scopes : [];
  if (grantedScopes.includes(scope)) return;

  throw new Error(
    `OAuth token is missing required scope "${scope}". Reconnect the MCP client and grant that scope.`,
  );
}

export function missingToolScopeForMcpBody(body, grantedScopes = [], exposedScopes = []) {
  const messages = Array.isArray(body) ? body : [body];

  for (const message of messages) {
    if (!message || message.method !== "tools/call") continue;
    const missing = gatewayToolRequiresScope(message.params?.name, grantedScopes, exposedScopes);
    if (missing) return missing;
  }

  return "";
}

/**
 * The MCP server one gateway request is answered by. tools/list and tools/call
 * reach the upstreams only when asked, so a cancellation or ping never waits on
 * an upstream that is not answering.
 */
export function createToolsServer({
  enabledAuth = authEnabled,
  exposedScopes = [],
  publicOrigin,
} = {}) {
  const exposedList = normalizeScopeList(exposedScopes);
  const instructions = getInstructionsForExposedScopes(exposedList);
  const server = new Server(
    { name: APP_NAME, version: APP_VERSION, icons: hostIcons(publicOrigin) },
    { capabilities: { tools: {} }, ...(instructions ? { instructions } : {}), ...mcpTelemetryOptions() },
  );
  server.setRequestHandler("tools/list", async () => {
    const { tools } = await listGatewayTools({ exposedScopes: exposedList, enabledAuth });
    return { tools };
  });
  server.setRequestHandler("tools/call", (request, ctx) =>
    callGatewayToolInScopes(request.params.name, request.params.arguments, {
      exposedScopes: exposedList,
      requireScope: (scope) => requireToolScope(ctx, scope, { enabled: enabledAuth }),
    }));
  return server;
}
