import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { z } from "zod";
import {
  APP_NAME,
  APP_VERSION,
  authEnabled,
  describeError,
  registerMountScopes,
  splitScopeValues,
  toolMetaForScopes,
} from "../config.mjs";
import {
  describeUpstream,
  loadGatewayMcpConfigFile,
  northboundToolName,
  remapToolArguments,
  resolveUpstreamToolName,
  toolAllowedByExport,
} from "./config.mjs";
import { resolveStdioCommand } from "../../shared/mcp-config-common.mjs";

const EMPTY_OBJECT_JSON_SCHEMA = { type: "object", properties: {} };
const TOOL_CATALOG_REFRESH_MS = 30_000;
/** Accept any tool arguments; upstream JSON Schema is exposed via tools/list rewrite. */
const PASSTHROUGH_ARGS = z.object({}).passthrough();

/** @type {Map<string, { source: object, client: Client, transport: StreamableHTTPClientTransport, tools: any[] | null, toolsRefreshAfter: number, toolsRefreshPromise: Promise<any[]> | null, connectPromise?: Promise<void>, closed: boolean, connected: boolean, intentionalClose: boolean }>} */
const sessionsByScope = new Map();

/** scope -> shutdown of an evicted stdio child; a replacement must wait for its close event */
const closingSessionsByScope = new Map();

/** scope -> pending restart timer for stdio mounts configured with ensure.restart */
const ensureRestartTimers = new Map();

/** toolName -> mount scopes that currently advertise it (from the last successful list) */
const toolScopeIndex = new Map();

let configuredSources = [];

function owningSource(source) {
  if (!source?.shareUpstreamWith) return source;
  const owner = getSourceByScope(source.shareUpstreamWith);
  if (!owner || owner.shareUpstreamWith) {
    throw new Error(`Invalid shared upstream owner for ${source.scope}: ${source.shareUpstreamWith}`);
  }
  return owner;
}

function rebuildToolScopeIndex() {
  toolScopeIndex.clear();
  for (const source of configuredSources) {
    const session = sessionsByScope.get(owningSource(source).scope);
    if (!session) continue;
    for (const tool of session.tools ?? []) {
      const north = northboundToolName(source, tool.name);
      if (toolAllowedByExport(source.export, tool.name)) {
        const scopes = toolScopeIndex.get(north) ?? new Set();
        scopes.add(source.scope);
        toolScopeIndex.set(north, scopes);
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

function upstreamFingerprint(source) {
  const upstream = source?.upstream || {};
  return JSON.stringify({
    type: upstream.type || "",
    command: upstream.command || "",
    args: upstream.args ?? [],
    cwd: upstream.cwd || "",
    env: upstream.env ?? {},
    url: upstream.url || "",
  });
}

export function setGatewayMcpSources(sources = []) {
  configuredSources = Array.isArray(sources) ? [...sources] : [];
  const byScope = new Map(configuredSources.map((source) => [source.scope, source]));
  for (const scope of ensureRestartTimers.keys()) {
    if (!byScope.get(scope)?.ensure?.restart) cancelEnsuredRestart(scope);
  }
  for (const [scope, session] of sessionsByScope) {
    const next = byScope.get(scope);
    if (!next || upstreamFingerprint(next) !== upstreamFingerprint(session.source)) {
      void closeSession(scope);
      continue;
    }
    session.source = next;
  }
  for (const source of configuredSources) {
    if (!source.shareUpstreamWith && source.ensure?.restart && !sessionsByScope.has(source.scope)) {
      scheduleEnsuredRestart(source, { delayMs: 0 });
    }
  }
  rebuildToolScopeIndex();
}

export function getGatewayMcpSources() {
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

function evictSession(session) {
  session.closed = true;
  if (sessionsByScope.get(session.source.scope) !== session) return false;
  sessionsByScope.delete(session.source.scope);
  rebuildToolScopeIndex();
  return true;
}

function cancelEnsuredRestart(scope) {
  const timer = ensureRestartTimers.get(scope);
  if (timer) clearTimeout(timer);
  ensureRestartTimers.delete(scope);
}

function scheduleEnsuredRestart(source, { delayMs = 1_000 } = {}) {
  const scope = source?.scope;
  if (!scope || !source.ensure?.restart || ensureRestartTimers.has(scope)) return;

  const timer = setTimeout(async () => {
    ensureRestartTimers.delete(scope);
    const current = getSourceByScope(scope);
    if (
      !current?.ensure?.restart ||
      upstreamFingerprint(current) !== upstreamFingerprint(source) ||
      sessionsByScope.has(scope)
    ) {
      return;
    }
    try {
      await ensureSession(current);
    } catch (error) {
      console.error(
        `gateway MCP ensure restart failed for ${current.id} (${scope}): ${describeError(error)}`,
      );
      scheduleEnsuredRestart(current, { delayMs: 5_000 });
    }
  }, delayMs);
  timer.unref?.();
  ensureRestartTimers.set(scope, timer);
}

async function closeSessionTransport(session) {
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
  if (session.source.upstream?.type === "stdio") await session.processClosed;
}

function retireSession(session, { restart = false } = {}) {
  const scope = session.source.scope;
  session.intentionalClose = true;
  if (!evictSession(session)) return closingSessionsByScope.get(scope) ?? Promise.resolve();
  const closing = closeSessionTransport(session);
  closingSessionsByScope.set(scope, closing);
  void closing.then(() => {
    if (closingSessionsByScope.get(scope) === closing) closingSessionsByScope.delete(scope);
    if (restart) scheduleEnsuredRestart(session.source);
  });
  return closing;
}

async function closeSession(scope) {
  const session = sessionsByScope.get(scope);
  if (!session) return closingSessionsByScope.get(scope);
  await retireSession(session);
}

export async function closeAllGatewaySessions() {
  for (const scope of [...ensureRestartTimers.keys()]) cancelEnsuredRestart(scope);
  await Promise.allSettled([
    ...[...sessionsByScope.keys()].map((scope) => closeSession(scope)),
    ...closingSessionsByScope.values(),
  ]);
  for (const scope of [...ensureRestartTimers.keys()]) cancelEnsuredRestart(scope);
}

function normalizeReloadScopes(scopes) {
  if (scopes == null || scopes === "") return [];
  return splitScopeValues(Array.isArray(scopes) ? scopes : [scopes]);
}

function selectSourcesForReload(sources, scopes) {
  const want = normalizeReloadScopes(scopes);
  if (want.length === 0) return [...sources];
  const selected = [];
  const missing = [];
  for (const name of want) {
    const source = sources.find((entry) => entry.scope === name || entry.id === name);
    if (!source) missing.push(name);
    else if (!selected.some((entry) => entry.scope === source.scope)) selected.push(source);
  }
  if (missing.length) {
    throw new Error(`Unknown gateway MCP mount: ${missing.join(", ")}`);
  }
  return selected;
}

function summarizeReloadSource(source) {
  return {
    id: source.id,
    scope: source.scope,
    type: source.upstream?.type || "",
    url: describeUpstream(source.upstream),
  };
}

async function reloadGatewayMcpConfigUnlocked({ probe = true, filePath } = {}) {
  let config;
  try {
    config = loadGatewayMcpConfigFile(filePath);
  } catch (error) {
    throw new Error(
      `Kept existing gateway MCP mounts; failed to reload config: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  registerMountScopes(config.sources.map((source) => source.scope));
  // setGatewayMcpSources keeps a running upstream whose definition is
  // unchanged and closes one that changed or was removed.
  setGatewayMcpSources(config.sources);
  const health = probe === false ? [] : await Promise.all(config.sources.map((source) => probeGatewayMcpSourceHealth(source)));
  return {
    ok: health.every((row) => row.ok),
    missing: Boolean(config.missing),
    filePath: config.filePath,
    httpForwards: config.httpForwards,
    sources: config.sources.map(summarizeReloadSource),
    health,
  };
}

let reloadChain = Promise.resolve();

/**
 * Re-read gateway_mcp.json and replace the mount catalog. Upstreams whose
 * definition changed are restarted; the others keep running.
 */
export function reloadGatewayMcpConfig(opts = {}) {
  const run = reloadChain.then(
    () => reloadGatewayMcpConfigUnlocked(opts),
    () => reloadGatewayMcpConfigUnlocked(opts),
  );
  reloadChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

/**
 * Kill and respawn currently configured mounts without re-reading the file.
 * Used by tests and by reload after the catalog is already updated.
 */
export async function restartGatewayMcpSessions({ scopes, probe = true } = {}) {
  const selected = selectSourcesForReload(configuredSources, scopes);
  await Promise.all(selected.map((source) => closeSession(source.scope)));
  const health = probe === false ? [] : await Promise.all(selected.map((source) => probeGatewayMcpSourceHealth(source)));
  return {
    ok: health.every((row) => row.ok),
    reloaded: selected.map(summarizeReloadSource),
    health,
  };
}

const DEFAULT_HEALTH_TIMEOUT_MS = Number(process.env.MCP_GATEWAY_MCP_HEALTH_TIMEOUT_MS ?? 8000);

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function exportedToolNames(source, upstreamTools) {
  return upstreamTools
    .filter((tool) => tool?.name && toolAllowedByExport(source.export, tool.name))
    .map((tool) => northboundToolName(source, tool.name));
}

/** Probe one gateway MCP source: reachable or not, plus the tool names it exports. Never throws. */
export async function probeGatewayMcpSourceHealth(source, { timeoutMs } = {}) {
  const started = Date.now();
  const waitMs =
    timeoutMs ?? (source?.upstream?.type === "stdio" ? 30_000 : DEFAULT_HEALTH_TIMEOUT_MS);
  const target = describeUpstream(source?.upstream);
  try {
    const tools = await withTimeout(
      (async () => {
        const session = await ensureSession(source);
        return refreshUpstreamTools(session);
      })(),
      waitMs,
      `health probe timed out after ${waitMs}ms`,
    );
    return {
      ok: true,
      scope: source.scope,
      id: source.id,
      url: target,
      ms: Date.now() - started,
      tools: exportedToolNames(source, tools),
    };
  } catch (error) {
    if (sessionsByScope.get(source.scope)?.tools === null) await closeSession(source.scope);
    return {
      ok: false,
      scope: source.scope,
      id: source.id,
      url: target,
      ms: Date.now() - started,
      tools: [],
      error: describeError(error),
    };
  }
}

export async function probeAllGatewayMcpHealth({ timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
  return Promise.all(configuredSources.map((source) => probeGatewayMcpSourceHealth(source, { timeoutMs })));
}

export function formatGatewayMcpHealthLog(result) {
  const status = result.ok ? "UP" : "DOWN";
  const lines = [
    `gateway MCP health [${result.scope}] ${status}  ${result.url}  (${result.ms}ms)`,
  ];
  if (!result.ok) {
    lines.push(`  error: ${result.error || "unknown"}`);
    return lines.join("\n");
  }
  lines.push(`  tools: ${result.tools.length ? result.tools.join(", ") : "(none)"}`);
  return lines.join("\n");
}

function attachStdioStderr(source, transport) {
  const stream = transport.stderr;
  if (!stream || typeof stream.on !== "function") return;
  stream.setEncoding("utf8");
  let buf = "";
  stream.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line.trim()) console.error(`[mcp:${source.id}] ${line.slice(0, 500)}`);
    }
  });
}

const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

export function stdioTransportEnv(extra = {}, { platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32") return { ...extra };
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || "C:\Windows";
  return {
    ComSpec: env.ComSpec || env.COMSPEC || systemRoot + "\System32\cmd.exe",
    PATHEXT: env.PATHEXT || DEFAULT_WINDOWS_PATHEXT,
    ...extra,
  };
}

function createUpstreamTransport(source) {
  const upstream = source.upstream;
  if (upstream.type === "stdio") {
    const transport = new StdioClientTransport({
      command: resolveStdioCommand(upstream.command),
      args: upstream.args ?? [],
      env: stdioTransportEnv(upstream.env ?? {}),
      cwd: upstream.cwd || undefined,
      stderr: "pipe",
    });
    attachStdioStderr(source, transport);
    return transport;
  }
  return new StreamableHTTPClientTransport(new URL(upstream.url), {
    requestInit: {
      headers: upstreamRequestHeaders(source.upstreamAuth),
    },
  });
}

async function ensureSession(source) {
  source = owningSource(source);
  while (closingSessionsByScope.has(source.scope)) {
    await withTimeout(
      closingSessionsByScope.get(source.scope),
      10_000,
      `Previous gateway MCP upstream for ${source.scope} did not exit after shutdown`,
    );
  }
  const existing = sessionsByScope.get(source.scope);
  if (existing?.client && !existing.closed) {
    if (existing.connectPromise) await existing.connectPromise;
    return existing;
  }

  const transport = createUpstreamTransport(source);
  const client = new Client({ name: `${APP_NAME}-gateway`, version: APP_VERSION }, { capabilities: {} });
  let resolveProcessClosed;
  const processClosed = new Promise((resolve) => { resolveProcessClosed = resolve; });
  const session = {
    source,
    client,
    transport,
    tools: null,
    toolsRefreshAfter: 0,
    toolsRefreshPromise: null,
    connectPromise: null,
    closed: false,
    connected: false,
    intentionalClose: false,
    processClosed,
  };
  client.onclose = () => {
    resolveProcessClosed();
    const shouldRestart = session.connected && !session.intentionalClose && evictSession(session);
    if (shouldRestart) scheduleEnsuredRestart(session.source);
  };
  sessionsByScope.set(source.scope, session);

  session.connectPromise = (async () => {
    await client.connect(transport);
  })();

  try {
    await session.connectPromise;
    session.connected = true;
  } catch (error) {
    evictSession(session);
    try {
      await client.close();
    } catch {
      // ignore
    }
    throw new Error(
      `Failed to connect gateway MCP source "${source.id}" (${source.scope}) at ${describeUpstream(source.upstream)}: ${describeError(error)}`,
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
    name: override.name || tool.name,
    title: override.title ?? tool.title ?? annotations?.title,
    description: override.description ?? tool.description,
    inputSchema: override.inputSchema ? override.inputSchema : tool.inputSchema,
    outputSchema: override.outputSchema ? override.outputSchema : tool.outputSchema,
    annotations,
    _meta: tool._meta,
  };
}

function refreshUpstreamTools(session) {
  session.toolsRefreshPromise ??= session.client.listTools()
    .then((listed) => {
      session.tools = Array.isArray(listed?.tools) ? listed.tools : [];
      rebuildToolScopeIndex();
      return session.tools;
    })
    .catch((error) => {
      if (session.tools !== null && !session.closed) {
        console.warn(`gateway MCP catalog refresh failed for ${session.source.id} (${session.source.scope}): ${describeError(error)}`);
      }
      throw handleUpstreamFailure(session, error, { retireOnTimeout: session.tools === null });
    })
    .finally(() => {
      session.toolsRefreshAfter = Date.now() + TOOL_CATALOG_REFRESH_MS;
      session.toolsRefreshPromise = null;
    });
  return session.toolsRefreshPromise;
}

function handleUpstreamFailure(session, error, { retireOnTimeout = true } = {}) {
  if (retireOnTimeout && error?.code === ErrorCode.RequestTimeout && session.source.ensure?.restart) {
    void retireSession(session, { restart: true });
  }

  const hint = session.source.ensure?.disconnectHint?.trim();
  if (session.closed && hint && error instanceof Error && !error.message.includes(hint)) {
    // Keep the original McpError instance (and therefore its numeric code/data).
    error.message = `${error.message}\n${hint}`;
  }
  return error;
}

// A mount's upstreamMeta travels as request _meta so a shared upstream can tell
// which mount a call came through; the gateway does not interpret it.
function upstreamToolRequest(source, upstreamName, args) {
  return {
    name: upstreamName,
    arguments: remapToolArguments(source, upstreamName, args ?? {}),
    ...(source.upstreamMeta ? { _meta: source.upstreamMeta } : {}),
  };
}

async function callUpstreamTool(session, request) {
  try {
    return await session.client.callTool(request, undefined, {
      timeout: session.source.requestTimeoutMs,
    });
  } catch (error) {
    // A tool may still be doing useful bounded external work. Its caller's
    // deadline is not evidence that the transport or process died; never kill
    // shared namespaces or replay the operation merely because its reply is late.
    throw handleUpstreamFailure(session, error, { retireOnTimeout: false });
  }
}

/** The tools a mount scope exports to MCP clients. */
export async function listGatewayToolsForScope(scope, { forceRefresh = false } = {}) {
  const source = getSourceByScope(scope);
  if (!source) return [];

  const session = await ensureSession(source);
  if (session.tools === null || forceRefresh) {
    try {
      await refreshUpstreamTools(session);
    } catch (error) {
      if (session.tools === null || session.closed || error?.code !== ErrorCode.RequestTimeout) throw error;
    }
  } else if (!session.toolsRefreshPromise && Date.now() >= session.toolsRefreshAfter) {
    void refreshUpstreamTools(session).catch(() => {});
  }

  return session.tools
    .filter((tool) => toolAllowedByExport(source.export, tool.name))
    .map((tool) => applyToolOverrides(tool, source));
}

export async function callGatewayTool(scope, name, args = {}) {
  const source = getSourceByScope(scope);
  if (!source) throw new Error(`Unknown gateway MCP mount scope: ${scope}`);

  const upstreamName = resolveUpstreamToolName(source, name);
  if (!toolAllowedByExport(source.export, upstreamName)) {
    throw new Error(`Tool "${name}" is not exported by gateway MCP source "${source.id}".`);
  }

  const session = await ensureSession(source);
  return callUpstreamTool(session, upstreamToolRequest(source, upstreamName, args));
}

function instructionsForExposedScopes(exposedScopeList) {
  const mountScopes = exposedScopeList.filter((scope) => getSourceByScope(scope));
  if (mountScopes.length === 1 && exposedScopeList.length === 1) {
    return getSourceByScope(mountScopes[0])?.export?.serverInstructions || "";
  }
  if (mountScopes.length === 0) return "";
  const titles = mountScopes.map((scope) => getSourceByScope(scope)?.title || scope);
  return `Mounted gateway MCP sources: ${titles.join(", ")}.`;
}

export function getInstructionsForExposedScopes(exposedScopes = []) {
  return instructionsForExposedScopes([...exposedScopes]);
}

/**
 * Register proxied tools for every exposed gateway_mcp mount scope onto an McpServer.
 * Throws if a tool name would collide with an already-registered tool.
 *
 * Upstream tools carry JSON Schema; McpServer.registerTool only accepts Zod, so we
 * register with a passthrough Zod object and rewrite tools/list to emit the original
 * upstream JSON Schema (and optional outputSchema) to clients.
 */
export async function registerGatewayTools(server, {
  exposedScopes = [],
  enabledAuth = authEnabled,
  registeredToolNames = new Set(),
  requireToolScope: requireScope = () => {},
} = {}) {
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
      console.error(`gateway MCP listTools failed for ${source.id} (${scope}):`, error);
      throw error;
    }

    for (const tool of tools) {
      if (registeredToolNames.has(tool.name)) {
        throw new Error(
          `Tool name conflict: "${tool.name}" is already registered; cannot also mount from gateway MCP source "${source.id}" (scope ${scope}).`,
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
          ...(enabledAuth ? toolMetaForScopes([scope]) : {}),
          gatewayMcp: {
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
          console.error(`gateway MCP tools/call failed for ${source.id}.${tool.name}:`, error);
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
