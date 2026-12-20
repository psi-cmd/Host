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
  getGatewayMcpSources,
  listGatewayTools,
} from "./mcp/gateway.mjs";
import { resolveUpstreamToolName, toolAllowedByExport } from "./mcp/config.mjs";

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

/**
 * Mounted tools (gateway_mcp sources) are checked against their mount scope,
 * limited to the scopes of the current connection (exposedScopes) so that
 * same-named tools of different mounts do not interfere.
 * @returns {{mounted: boolean, missing: string}} mounted: whether the tool is a
 *   mounted one; missing: the mount scope still needed ("" when satisfied)
 */
function mountedToolScopeInfo(toolName, grantedScopes = [], exposedScopes = []) {
  const exposingScopes = [];
  for (const source of getGatewayMcpSources()) {
    const upstreamName = resolveUpstreamToolName(source, toolName);
    if (toolAllowedByExport(source.export, upstreamName)) exposingScopes.push(source.scope);
  }
  if (exposingScopes.length === 0) return { mounted: false, missing: "" };
  const inContext =
    exposedScopes.length > 0 ? exposingScopes.filter((s) => exposedScopes.includes(s)) : exposingScopes;
  if (inContext.length === 0) return { mounted: false, missing: "" }; // 当前 connector 上下文没有该挂载工具
  const accepted = [...new Set(inContext)];
  return {
    mounted: true,
    missing: accepted.some((s) => grantedScopes.includes(s)) ? "" : accepted[0],
  };
}

export function missingToolScopeForMcpBody(body, grantedScopes = [], exposedScopes = []) {
  const messages = Array.isArray(body) ? body : [body];

  for (const message of messages) {
    if (!message || message.method !== "tools/call") continue;
    const toolName = message.params?.name;

    // 挂载工具按当前 connector 上下文的挂载 scope 校验
    const mountedInfo = mountedToolScopeInfo(toolName, grantedScopes, exposedScopes);
    if (mountedInfo.mounted) {
      if (mountedInfo.missing) return mountedInfo.missing;
      continue;
    }

    const gatewayMissing = gatewayToolRequiresScope(toolName, grantedScopes);
    if (gatewayMissing) return gatewayMissing;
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
