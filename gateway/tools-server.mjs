import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { hostIcons } from "../shared/host-brand.mjs";
import {
  APP_NAME,
  APP_VERSION,
  authEnabled,
  normalizeScopeList,
} from "./config.mjs";
import {
  gatewayToolRequiresScope,
  getInstructionsForExposedScopes,
  getGatewayMcpSources,
  registerGatewayTools,
} from "./mcp/gateway.mjs";
import { resolveUpstreamToolName, toolAllowedByExport } from "./mcp/config.mjs";

export function normalizeExposedScopes(scopes) {
  return new Set(normalizeScopeList(scopes));
}

export function requireToolScope(extra, scope, { enabled = authEnabled } = {}) {
  if (!enabled) return;

  const grantedScopes = Array.isArray(extra?.authInfo?.scopes) ? extra.authInfo.scopes : [];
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

export async function createToolsServer({
  enabledAuth = authEnabled,
  exposedScopes = [],
  publicOrigin,
  body,
} = {}) {
  const exposedList = normalizeScopeList(exposedScopes);
  const instructions = getInstructionsForExposedScopes(exposedList);
  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION, icons: hostIcons(publicOrigin) },
    instructions ? { instructions } : undefined,
  );
  // Let the transport validate and acknowledge cancellations without contacting
  // any upstream. A cancellation can arrive while the upstream is unresponsive.
  const messages = Array.isArray(body) ? body : [body];
  if (messages.length > 0 && messages.every(message =>
    message?.method === "notifications/cancelled" && !Object.hasOwn(message, "id"))) return server;

  const scopedRequireToolScope = (extra, scope) => requireToolScope(extra, scope, { enabled: enabledAuth });

  await registerGatewayTools(server, {
    exposedScopes: exposedList,
    enabledAuth,
    registeredToolNames: new Set(),
    requireToolScope: scopedRequireToolScope,
  });

  server.setToolRequestHandlers?.();

  return server;
}
