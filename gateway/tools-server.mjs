import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ACCEPTED_SCOPE_ALIASES,
  APP_NAME,
  APP_VERSION,
  authEnabled,
  normalizeScopeList,
} from "../config.mjs";
import {
  gatewayToolRequiresScope,
  getInstructionsForExposedScopes,
  getLocalMcpSources,
  registerGatewayTools,
} from "./local-mcp/gateway.mjs";
import { resolveUpstreamToolName, toolExposedOnMcp } from "./local-mcp/config.mjs";

export function normalizeExposedScopes(scopes) {
  return new Set(normalizeScopeList(scopes));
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

/**
 * 挂载工具 (gateway_mcp source 暴露为 ChatGPT MCP 的) 按挂载 scope 校验。
 * 限定在当前 connector 上下文 (exposedScopes) 内, 避免不同挂载源的同名工具互相干扰。
 * @returns {{mounted: boolean, missing: string}} mounted=是否挂载工具; missing=缺失的挂载 scope ("" 表示满足)
 */
function mountedToolScopeInfo(toolName, grantedScopes = [], exposedScopes = []) {
  const exposingScopes = [];
  for (const source of getLocalMcpSources()) {
    const upstreamName = resolveUpstreamToolName(source, toolName);
    if (toolExposedOnMcp(source.export, upstreamName)) exposingScopes.push(source.scope);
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
} = {}) {
  const exposedList = normalizeScopeList(exposedScopes);
  const instructions = getInstructionsForExposedScopes(exposedList);
  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION },
    instructions ? { instructions } : undefined,
  );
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
