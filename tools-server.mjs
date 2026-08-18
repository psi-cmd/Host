import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ACCEPTED_SCOPE_ALIASES,
  APP_NAME,
  APP_VERSION,
  authEnabled,
  normalizeScopeList,
} from "./config.mjs";
import { registerArticleContentTools, ARTICLE_CONTENT_TOOL_REQUIRED_SCOPES } from "./article-content-tools.mjs";
import { registerArticlePdfTools, ARTICLE_PDF_TOOL_REQUIRED_SCOPES } from "./article-pdf-tools.mjs";
import { registerScholarTools, SCHOLAR_TOOL_REQUIRED_SCOPES } from "./scholar-tools.mjs";
import { registerSubtitleTools, SUBTITLE_TOOL_REQUIRED_SCOPES } from "./subtitle-tools.mjs";
import { registerWslTools, WSL_TOOL_REQUIRED_SCOPES } from "./wsl-tools.mjs";
import {
  gatewayToolRequiresScope,
  getInstructionsForExposedScopes,
  getLocalMcpSources,
  registerGatewayTools,
} from "./mcp-gateway.mjs";
import { resolveUpstreamToolName, toolExposedOnMcp } from "./local-mcp-config.mjs";

export const TOOL_REQUIRED_SCOPES = {
  ...SUBTITLE_TOOL_REQUIRED_SCOPES,
  ...WSL_TOOL_REQUIRED_SCOPES,
  ...SCHOLAR_TOOL_REQUIRED_SCOPES,
  ...ARTICLE_PDF_TOOL_REQUIRED_SCOPES,
  ...ARTICLE_CONTENT_TOOL_REQUIRED_SCOPES,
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

/**
 * 挂载工具 (local_mcp source 暴露为 ChatGPT MCP 的) 按挂载 scope 校验, 不落入内置工具名表。
 * 限定在当前 connector 上下文 (exposedScopes) 内, 避免同名冲突:
 *   如 bridge 的 read (scope=portal) vs 内置 read 工具 (scope=read)。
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
  if (inContext.length === 0) return { mounted: false, missing: "" }; // 当前 connector 上下文没有该挂载工具 → 走内置表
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

    // 挂载工具优先 (按当前 connector 上下文的挂载 scope); 通过后跳过内置表
    const mountedInfo = mountedToolScopeInfo(toolName, grantedScopes, exposedScopes);
    if (mountedInfo.mounted) {
      if (mountedInfo.missing) return mountedInfo.missing;
      continue;
    }

    const requiredScope = TOOL_REQUIRED_SCOPES[toolName];
    if (requiredScope) {
      const acceptedScopes = ACCEPTED_SCOPE_ALIASES[requiredScope] ?? [requiredScope];
      if (!acceptedScopes.some((acceptedScope) => grantedScopes.includes(acceptedScope))) {
        return requiredScope;
      }
      continue;
    }

    const gatewayMissing = gatewayToolRequiresScope(toolName, grantedScopes);
    if (gatewayMissing) return gatewayMissing;
  }

  return "";
}

export async function createToolsServer({
  articlePdfRuntime,
  enabledAuth = authEnabled,
  exposedScopes = [],
} = {}) {
  const exposedList = normalizeScopeList(exposedScopes);
  const allowedScopes = normalizeExposedScopes(exposedList);
  const instructions = getInstructionsForExposedScopes(exposedList);
  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION },
    instructions ? { instructions } : undefined,
  );
  const toolRegistration = createScopedToolRegistration(server, exposedList);
  const scopedRequireToolScope = (extra, scope) => requireToolScope(extra, scope, { enabled: enabledAuth });

  registerSubtitleTools(toolRegistration, { requireToolScope: scopedRequireToolScope });
  registerWslTools(toolRegistration, { requireToolScope: scopedRequireToolScope });
  registerScholarTools(toolRegistration, { requireToolScope: scopedRequireToolScope });
  if (articlePdfRuntime) {
    registerArticlePdfTools(toolRegistration, {
      requireToolScope: scopedRequireToolScope,
      runtime: articlePdfRuntime,
    });
    registerArticleContentTools(toolRegistration, {
      requireToolScope: scopedRequireToolScope,
      runtime: articlePdfRuntime,
    });
  }

  const registeredToolNames = new Set(
    Object.entries(TOOL_REQUIRED_SCOPES)
      .filter(([, scope]) => allowedScopes.has(scope))
      .map(([name]) => name),
  );

  await registerGatewayTools(server, {
    exposedScopes: exposedList,
    enabledAuth,
    registeredToolNames,
    requireToolScope: scopedRequireToolScope,
  });

  server.setToolRequestHandlers?.();

  return server;
}
