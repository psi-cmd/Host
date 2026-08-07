import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { z } from "zod";
import {
  APP_NAME,
  APP_VERSION,
  authEnabled,
  describeError,
  toolMetaForScopes,
} from "./config.mjs";
import {
  readReadmeFirstFile,
  toolAllowedByExport,
  toolExposedOnMcp,
  toolIsPageBridgeWrite,
} from "./local-mcp-config.mjs";

const EMPTY_OBJECT_JSON_SCHEMA = { type: "object", properties: {} };
/** Accept any tool arguments; upstream JSON Schema is exposed via tools/list rewrite. */
const PASSTHROUGH_ARGS = z.object({}).passthrough();

export const README_FIRST_TOOL_NAME = "README_FIRST";
export const GET_FUNCTION_SCHEMA_TOOL_NAME = "GET_FUNCTION_SCHEMA";

/** ChatGPT 侧工具名 = 可选命名空间前缀 + 上游工具名 (export.toolNamePrefix, 如 "portal.") */
export function chatGptToolName(source, toolName) {
  const prefix = source?.export?.toolNamePrefix || "";
  return prefix ? prefix + toolName : toolName;
}

/** 反向: 去掉 ChatGPT 侧前缀, 还原上游工具名 */
export function upstreamToolName(source, chatGptName) {
  const prefix = source?.export?.toolNamePrefix || "";
  if (prefix && typeof chatGptName === "string" && chatGptName.startsWith(prefix)) {
    return chatGptName.slice(prefix.length);
  }
  return chatGptName;
}

const GET_FUNCTION_SCHEMA_INPUT = {
  type: "object",
  properties: {
    names: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      description: "Tool names to fetch required args and JSON Schema for.",
    },
  },
  required: ["names"],
  additionalProperties: false,
};

/** @type {Map<string, { source: object, client: Client, transport: StreamableHTTPClientTransport, tools: any[], toolsFetchedAt: number, connectPromise?: Promise<void> }>} */
const sessionsByScope = new Map();

/** toolName -> mount scopes that currently advertise it on ChatGPT MCP (from last successful list) */
const toolScopeIndex = new Map();

/** write toolName -> mount scope (flattened catalog for page-bridge / userscript) */
const writeToolScopeIndex = new Map();

let configuredSources = [];

function rebuildToolScopeIndex() {
  toolScopeIndex.clear();
  writeToolScopeIndex.clear();
  for (const session of sessionsByScope.values()) {
    const source = session.source;
    for (const tool of session.tools) {
      if (toolExposedOnMcp(source.export, tool.name)) {
        const exposed = chatGptToolName(source, tool.name);
        const scopes = toolScopeIndex.get(exposed) ?? new Set();
        scopes.add(source.scope);
        toolScopeIndex.set(exposed, scopes);
      }
      if (toolIsPageBridgeWrite(source.export, tool.name)) {
        writeToolScopeIndex.set(tool.name, source.scope);
      }
    }
    if (source.README_FIRST) {
      for (const synthetic of [README_FIRST_TOOL_NAME, GET_FUNCTION_SCHEMA_TOOL_NAME]) {
        const exposed = chatGptToolName(source, synthetic);
        const scopes = toolScopeIndex.get(exposed) ?? new Set();
        scopes.add(source.scope);
        toolScopeIndex.set(exposed, scopes);
      }
    }
  }
}

function upstreamRequestHeaders(upstreamAuth) {
  const headers = {};
  if (!upstreamAuth || upstreamAuth.type === "none") return headers;
  if (upstreamAuth.type === "bearer") {
    headers.Authorization = `Bearer ${upstreamAuth.token}`;
    return headers;
  }
  if (upstreamAuth.type === "header") {
    headers[upstreamAuth.name] = upstreamAuth.value;
  }
  return headers;
}

export function setLocalMcpSources(sources = []) {
  configuredSources = Array.isArray(sources) ? [...sources] : [];
  const keep = new Set(configuredSources.map((source) => source.scope));
  for (const scope of [...sessionsByScope.keys()]) {
    if (!keep.has(scope)) {
      void closeSession(scope);
    }
  }
  rebuildToolScopeIndex();
}

export function getLocalMcpSources() {
  return [...configuredSources];
}

export function getSourceByScope(scope) {
  return configuredSources.find((source) => source.scope === scope) ?? null;
}

export function getGatewayToolRequiredScope(toolName) {
  const scopes = toolScopeIndex.get(toolName);
  if (!scopes || scopes.size === 0) return "";
  return [...scopes][0];
}

export function gatewayToolRequiresScope(toolName, grantedScopes = []) {
  const scopes = toolScopeIndex.get(toolName);
  if (!scopes || scopes.size === 0) return "";
  const granted = new Set(grantedScopes);
  if ([...scopes].some((scope) => granted.has(scope))) return "";
  return [...scopes][0];
}

export function getPageBridgeWriteToolScope(toolName) {
  return writeToolScopeIndex.get(toolName) || "";
}

async function closeSession(scope) {
  const session = sessionsByScope.get(scope);
  if (!session) return;
  sessionsByScope.delete(scope);
  rebuildToolScopeIndex();
  try {
    await session.client.close();
  } catch {
    // best-effort
  }
  try {
    await session.transport.close();
  } catch {
    // best-effort
  }
}

export async function closeAllGatewaySessions() {
  await Promise.allSettled([...sessionsByScope.keys()].map((scope) => closeSession(scope)));
}

async function ensureSession(source) {
  const existing = sessionsByScope.get(source.scope);
  if (existing?.client) {
    if (existing.connectPromise) await existing.connectPromise;
    return existing;
  }

  const transport = new StreamableHTTPClientTransport(new URL(source.upstream.url), {
    requestInit: {
      headers: upstreamRequestHeaders(source.upstreamAuth),
    },
  });
  const client = new Client({ name: `${APP_NAME}-gateway`, version: APP_VERSION }, { capabilities: {} });
  const session = {
    source,
    client,
    transport,
    tools: [],
    toolsFetchedAt: 0,
    connectPromise: null,
  };
  sessionsByScope.set(source.scope, session);

  session.connectPromise = (async () => {
    await client.connect(transport);
  })();

  try {
    await session.connectPromise;
  } catch (error) {
    sessionsByScope.delete(source.scope);
    try {
      await client.close();
    } catch {
      // ignore
    }
    throw new Error(
      `Failed to connect local MCP source "${source.id}" (${source.scope}) at ${source.upstream.url}: ${describeError(error)}`,
      { cause: error },
    );
  } finally {
    session.connectPromise = null;
  }

  return session;
}

function applyToolOverrides(tool, source) {
  const override = source.export?.toolOverrides?.[tool.name] ?? {};
  const annotations = override.annotations
    ? { ...(tool.annotations || {}), ...override.annotations }
    : tool.annotations
      ? { ...tool.annotations }
      : undefined;
  return {
    name: tool.name,
    title: override.title ?? tool.title ?? annotations?.title,
    description: override.description ?? tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations,
    _meta: tool._meta,
  };
}

function formatJsonSchemaBlock(schema) {
  try {
    return JSON.stringify(schema ?? EMPTY_OBJECT_JSON_SCHEMA, null, 2);
  } catch {
    return JSON.stringify(EMPTY_OBJECT_JSON_SCHEMA, null, 2);
  }
}

function requiredFieldsFromSchema(schema) {
  if (!schema || typeof schema !== "object") return [];
  return Array.isArray(schema.required) ? schema.required.map(String) : [];
}

function formatToolSchemaSection(tool) {
  const schema = tool.inputSchema || EMPTY_OBJECT_JSON_SCHEMA;
  const required = requiredFieldsFromSchema(schema);
  const lines = [];
  const title = tool.title && tool.title !== tool.name ? ` — ${tool.title}` : "";
  lines.push(`### \`${tool.name}\`${title}`, "");
  if (tool.description) {
    lines.push(String(tool.description).trim(), "");
  }
  if (required.length > 0) {
    lines.push(`Required arguments: ${required.map((name) => `\`${name}\``).join(", ")}.`, "");
  } else {
    lines.push("Required arguments: _(none)_.", "");
  }
  lines.push("Arguments JSON Schema:", "", "```json", formatJsonSchemaBlock(schema), "```", "");
  return lines;
}

/**
 * Append a compact write-tool index (name/description) after the static skill.
 * Tools listed in export.exposedInReadme also get full required + JSON Schema.
 */
export function appendWriteToolConventions(skillText, writeTools = [], { exposedInReadme = [] } = {}) {
  const base = String(skillText || "").replace(/\s+$/, "");
  const exposed = new Set(exposedInReadme);
  const lines = [base, "", "## Write tools (live catalog)", ""];

  if (writeTools.length === 0) {
    lines.push("_No writeViaPageBridge tools are currently advertised by upstream._", "");
    return lines.join("\n");
  }

  for (const tool of writeTools) {
    const title = tool.title && tool.title !== tool.name ? ` — ${tool.title}` : "";
    const description = tool.description ? String(tool.description).trim() : "";
    lines.push(`- \`${tool.name}\`${title}${description ? `: ${description}` : ""}`);
  }
  lines.push("");

  const frequent = writeTools.filter((tool) => exposed.has(tool.name));
  if (frequent.length > 0) {
    lines.push("## Frequently used write schemas", "", "The following may be used frequently:", "");
    for (const tool of frequent) {
      lines.push(...formatToolSchemaSection(tool));
    }
  }

  return lines.join("\n");
}

/** Format GET_FUNCTION_SCHEMA results as markdown. */
export function formatFunctionSchemaCatalog(tools, { missing = [] } = {}) {
  const lines = [
    "# Function schemas",
    "",
    "Required arguments and JSON Schema for the requested tools.",
    "",
  ];
  if (tools.length === 0 && missing.length === 0) {
    lines.push("_No tools requested._", "");
    return lines.join("\n");
  }
  for (const tool of tools) {
    lines.push(...formatToolSchemaSection(tool));
  }
  if (missing.length > 0) {
    lines.push("## Missing", "");
    for (const name of missing) {
      lines.push(`- \`${name}\` (unknown or not exported on this mount)`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function listWriteToolsForScope(scope, { forceRefresh = false } = {}) {
  const source = getSourceByScope(scope);
  if (!source) return [];
  if ((source.export?.writeViaPageBridge ?? []).length === 0) return [];

  const session = await ensureSession(source);
  await refreshUpstreamTools(session, { forceRefresh });

  return session.tools
    .filter((tool) => toolIsPageBridgeWrite(source.export, tool.name))
    .map((tool) => applyToolOverrides(tool, source))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function buildReadmeFirstText(scope, { forceRefresh = false } = {}) {
  const source = getSourceByScope(scope);
  if (!source?.README_FIRST) {
    throw new Error(`Source "${source?.id || scope}" has no README_FIRST skill file.`);
  }
  const skillText = readReadmeFirstFile(source);
  const writeTools = await listWriteToolsForScope(scope, { forceRefresh });
  return appendWriteToolConventions(skillText, writeTools, {
    exposedInReadme: source.export?.exposedInReadme ?? [],
  });
}

export async function buildFunctionSchemaText(scope, names = [], { forceRefresh = false } = {}) {
  const source = getSourceByScope(scope);
  if (!source) throw new Error(`Unknown local MCP mount scope: ${scope}`);

  const requested = (Array.isArray(names) ? names : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  if (requested.length === 0) {
    throw new Error('GET_FUNCTION_SCHEMA requires a non-empty "names" array.');
  }

  const session = await ensureSession(source);
  await refreshUpstreamTools(session, { forceRefresh });
  const byName = new Map(
    session.tools
      .filter((tool) => toolAllowedByExport(source.export, tool.name))
      .map((tool) => [tool.name, applyToolOverrides(tool, source)]),
  );

  const found = [];
  const missing = [];
  const seen = new Set();
  for (const name of requested) {
    if (seen.has(name)) continue;
    seen.add(name);
    const tool = byName.get(name);
    if (!tool) {
      missing.push(name);
      continue;
    }
    found.push(tool);
  }
  return formatFunctionSchemaCatalog(found, { missing });
}

function readmeFirstToolDescriptor(source) {
  return {
    name: README_FIRST_TOOL_NAME,
    title: "README_FIRST",
    description:
      "Return the frontend-write skill plus a compact write-tool index (name/description). Use GET_FUNCTION_SCHEMA for argument schemas; frequently used tools listed in export.exposedInReadme include full schemas inline.",
    inputSchema: EMPTY_OBJECT_JSON_SCHEMA,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      localMcp: { id: source.id, scope: source.scope, synthetic: true },
    },
  };
}

function getFunctionSchemaToolDescriptor(source) {
  return {
    name: GET_FUNCTION_SCHEMA_TOOL_NAME,
    title: "GET_FUNCTION_SCHEMA",
    description:
      'Fetch required arguments and JSON Schema for one or more tools on this mount. Pass { "names": ["tool_a", "tool_b"] }. Prefer this over stuffing every write schema into README_FIRST.',
    inputSchema: GET_FUNCTION_SCHEMA_INPUT,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      localMcp: { id: source.id, scope: source.scope, synthetic: true },
    },
  };
}

async function refreshUpstreamTools(session, { forceRefresh = false } = {}) {
  const staleMs = 30_000;
  if (!forceRefresh && session.tools.length > 0 && Date.now() - session.toolsFetchedAt < staleMs) {
    return;
  }
  const listed = await session.client.listTools();
  session.tools = Array.isArray(listed?.tools) ? listed.tools : [];
  session.toolsFetchedAt = Date.now();
  rebuildToolScopeIndex();
}

/** ChatGPT-facing tools for a mount scope (excludes page-bridge writes; may include README_FIRST). */
export async function listGatewayToolsForScope(scope, { forceRefresh = false } = {}) {
  const source = getSourceByScope(scope);
  if (!source) return [];

  const session = await ensureSession(source);
  await refreshUpstreamTools(session, { forceRefresh });

  const tools = session.tools
    .filter((tool) => toolExposedOnMcp(source.export, tool.name))
    .map((tool) => applyToolOverrides(tool, source))
    .map((tool) => ({ ...tool, name: chatGptToolName(source, tool.name) }));

  if (source.README_FIRST) {
    tools.unshift({ ...getFunctionSchemaToolDescriptor(source), name: chatGptToolName(source, GET_FUNCTION_SCHEMA_TOOL_NAME) });
    tools.unshift({ ...readmeFirstToolDescriptor(source), name: chatGptToolName(source, README_FIRST_TOOL_NAME) });
  }
  return tools;
}

/** Flattened write-tool catalog for the userscript probe (names assumed unique across mounts). */
export async function listPageBridgeWriteTools({ forceRefresh = false } = {}) {
  const byName = new Map();
  const conflicts = [];

  for (const source of configuredSources) {
    if ((source.export?.writeViaPageBridge ?? []).length === 0) continue;
    const session = await ensureSession(source);
    await refreshUpstreamTools(session, { forceRefresh });

    for (const raw of session.tools) {
      if (!toolIsPageBridgeWrite(source.export, raw.name)) continue;
      const tool = applyToolOverrides(raw, source);
      const existing = byName.get(tool.name);
      if (existing && existing.scope !== source.scope) {
        conflicts.push({
          name: tool.name,
          scopes: [existing.scope, source.scope],
        });
        continue;
      }
      byName.set(tool.name, {
        name: tool.name,
        title: tool.title || tool.name,
        description: tool.description || "",
        inputSchema: tool.inputSchema || EMPTY_OBJECT_JSON_SCHEMA,
        annotations: tool.annotations || null,
        scope: source.scope,
        sourceId: source.id,
      });
    }
  }

  return {
    tools: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    conflicts,
  };
}

export async function callGatewayTool(scope, name, args = {}) {
  const source = getSourceByScope(scope);
  if (!source) throw new Error(`Unknown local MCP mount scope: ${scope}`);
  // ChatGPT 侧名带命名空间前缀 (toolNamePrefix) 时, 先还原为上游工具名
  name = upstreamToolName(source, name);

  if (name === README_FIRST_TOOL_NAME) {
    if (!source.README_FIRST) {
      throw new Error(`Source "${source.id}" has no README_FIRST skill file.`);
    }
    const text = await buildReadmeFirstText(scope);
    return {
      content: [{ type: "text", text }],
    };
  }

  if (name === GET_FUNCTION_SCHEMA_TOOL_NAME) {
    if (!source.README_FIRST) {
      throw new Error(`Source "${source.id}" does not expose GET_FUNCTION_SCHEMA (no README_FIRST mount).`);
    }
    const names = args?.names;
    const text = await buildFunctionSchemaText(scope, names);
    return {
      content: [{ type: "text", text }],
    };
  }

  if (!toolAllowedByExport(source.export, name)) {
    throw new Error(`Tool "${name}" is not exported by local MCP source "${source.id}".`);
  }

  // ChatGPT MCP path must not invoke page-bridge-only writes.
  if (toolIsPageBridgeWrite(source.export, name)) {
    throw new Error(
      `Tool "${name}" is writeViaPageBridge-only; call it via // MCP ${name} page blocks, not ChatGPT MCP tools/call.`,
    );
  }

  const session = await ensureSession(source);
  return session.client.callTool({ name, arguments: args ?? {} });
}

/** Page-bridge path: invoke a write tool by flattened name (scope resolved from catalog). */
export async function callPageBridgeWriteTool(name, args = {}) {
  const toolName = String(name || "").trim();
  if (!toolName) throw new Error("tool name must be a non-empty string.");

  // Ensure indexes are warm.
  await listPageBridgeWriteTools();

  const scope = writeToolScopeIndex.get(toolName);
  if (!scope) {
    throw new Error(`Unknown page-bridge write tool: ${toolName}`);
  }
  const source = getSourceByScope(scope);
  if (!source) throw new Error(`Unknown local MCP mount scope: ${scope}`);
  if (!toolIsPageBridgeWrite(source.export, toolName)) {
    throw new Error(`Tool "${toolName}" is not a page-bridge write tool for scope ${scope}.`);
  }

  const session = await ensureSession(source);
  return session.client.callTool({ name: toolName, arguments: args ?? {} });
}

function instructionsForExposedScopes(exposedScopeList) {
  const mountScopes = exposedScopeList.filter((scope) => getSourceByScope(scope));
  if (mountScopes.length === 1 && exposedScopeList.length === 1) {
    return getSourceByScope(mountScopes[0])?.export?.serverInstructions || "";
  }
  if (mountScopes.length === 0) return "";
  const titles = mountScopes.map((scope) => getSourceByScope(scope)?.title || scope);
  return `Mounted local MCP sources: ${titles.join(", ")}.`;
}

export function getInstructionsForExposedScopes(exposedScopes = []) {
  return instructionsForExposedScopes([...exposedScopes]);
}

/**
 * Register proxied tools for every exposed local_mcp mount scope onto an McpServer.
 * Throws if a tool name would collide with an already-registered tool.
 *
 * Upstream tools carry JSON Schema; McpServer.registerTool only accepts Zod, so we
 * register with a passthrough Zod object and rewrite tools/list to emit the original
 * upstream JSON Schema (and optional outputSchema) for ChatGPT.
 */
export async function registerGatewayTools(server, {
  exposedScopes = [],
  enabledAuth = authEnabled,
  registeredToolNames = new Set(),
  requireToolScope: requireScope = () => {},
} = {}) {
  void enabledAuth;
  const exposed = [...exposedScopes];
  const mountScopes = exposed.filter((scope) => getSourceByScope(scope));
  if (mountScopes.length === 0) return { instructions: "" };

  /** @type {Map<string, { inputSchema?: object, outputSchema?: object }>} */
  const rawSchemasByName = new Map();

  for (const scope of mountScopes) {
    const source = getSourceByScope(scope);
    let tools;
    try {
      tools = await listGatewayToolsForScope(scope);
    } catch (error) {
      console.error(`local MCP listTools failed for ${source.id} (${scope}):`, error);
      throw error;
    }

    for (const tool of tools) {
      if (registeredToolNames.has(tool.name)) {
        throw new Error(
          `Tool name conflict: "${tool.name}" is already registered; cannot also mount from local MCP source "${source.id}" (scope ${scope}).`,
        );
      }
      registeredToolNames.add(tool.name);

      if (tool.inputSchema && typeof tool.inputSchema === "object") {
        rawSchemasByName.set(tool.name, {
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema && typeof tool.outputSchema === "object"
            ? { outputSchema: tool.outputSchema }
            : {}),
        });
      }

      const config = {
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: PASSTHROUGH_ARGS,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        _meta: {
          ...(tool._meta && typeof tool._meta === "object" ? tool._meta : {}),
          ...toolMetaForScopes([scope]),
          localMcp: {
            id: source.id,
            scope,
            ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
          },
        },
      };

      server.registerTool(tool.name, config, async (args, extra) => {
        requireScope(extra, scope);
        try {
          const result = await callGatewayTool(scope, tool.name, args ?? {});
          return result;
        } catch (error) {
          console.error(`local MCP tools/call failed for ${source.id}.${tool.name}:`, error);
          return {
            isError: true,
            content: [{ type: "text", text: describeError(error) }],
          };
        }
      });
    }
  }

  if (rawSchemasByName.size > 0) {
    installJsonSchemaListRewrite(server, rawSchemasByName);
  }

  return { instructions: instructionsForExposedScopes(exposed) };
}

function installJsonSchemaListRewrite(mcpServer, rawSchemasByName) {
  mcpServer.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(mcpServer._registeredTools)
      .filter(([, tool]) => tool.enabled)
      .map(([name, tool]) => {
        const raw = rawSchemasByName.get(name);
        const toolDefinition = {
          name,
          title: tool.title,
          description: tool.description,
          inputSchema: raw?.inputSchema
            ? raw.inputSchema
            : (() => {
                const obj = normalizeObjectSchema(tool.inputSchema);
                return obj
                  ? toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: "input" })
                  : EMPTY_OBJECT_JSON_SCHEMA;
              })(),
          annotations: tool.annotations,
          execution: tool.execution,
          _meta: tool._meta,
        };
        if (raw?.outputSchema) {
          toolDefinition.outputSchema = raw.outputSchema;
        } else if (tool.outputSchema) {
          const obj = normalizeObjectSchema(tool.outputSchema);
          if (obj) {
            toolDefinition.outputSchema = toJsonSchemaCompat(obj, {
              strictUnions: true,
              pipeStrategy: "output",
            });
          }
        }
        return toolDefinition;
      }),
  }));
}
