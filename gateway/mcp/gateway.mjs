import { isDeepStrictEqual } from "node:util";
import { Client, SdkErrorCode, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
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
import { mcpTelemetryOptions } from "../../shared/telemetry.mjs";

const EMPTY_OBJECT_JSON_SCHEMA = { type: "object", properties: {} };
const TOOL_CATALOG_REFRESH_MS = 30_000;

function isRequestTimeout(error) {
  return error?.code === SdkErrorCode.RequestTimeout;
}

/** @type {Map<string, { source: object, client: Client, transport: StreamableHTTPClientTransport, tools: any[] | null, toolsRefreshAfter: number, toolsRefreshPromise: Promise<any[]> | null, connectPromise?: Promise<void>, closed: boolean, connected: boolean, intentionalClose: boolean }>} */
const sessionsByScope = new Map();

/** scope -> shutdown of an evicted stdio child; a replacement must wait for its close event */
const closingSessionsByScope = new Map();

/** scope -> pending restart timer for stdio mounts configured with ensure.restart */
const ensureRestartTimers = new Map();

// A mount owns the ordered routes visible under its scope. Shared mounts
// project the same upstream catalog with their own names and metadata.
const mounts = new Map();
let mountsByOwner = new Map();
let configuredSources = [];

function createMount(source) {
  const allowed = source.export?.allowTools ?? ["*"];
  const wildcard = allowed.includes("*");
  const names = wildcard
    ? new Set(Object.keys(source.export?.toolOverrides ?? {}).filter(name => northboundToolName(source, name) !== name))
    : new Set(allowed.map(name => northboundToolName(source, name)));
  return { source, allowed: wildcard ? null : new Set(allowed), names, routes: null };
}

function couldExport(mount, name) {
  // For a wildcard, only the original names hidden by renames are excluded.
  return mount.allowed ? mount.names.has(name) : !mount.names.has(name);
}

function owningSource(source) {
  if (!source?.shareUpstreamWith) return source;
  const owner = getSourceByScope(source.shareUpstreamWith);
  if (!owner || owner.shareUpstreamWith) {
    throw new Error(`Invalid shared upstream owner for ${source.scope}: ${source.shareUpstreamWith}`);
  }
  return owner;
}

function projectRoutes({ source, allowed }, tools) {
  const routes = new Map();
  for (const tool of tools) {
    if (allowed && !allowed.has(tool.name)) continue;
    const descriptor = applyToolOverrides(tool, source);
    const existing = routes.get(descriptor.name);
    if (existing) {
      existing.conflict = true;
      continue;
    }
    routes.set(descriptor.name, { descriptor, upstreamName: tool.name });
  }
  return routes;
}

function updateOwnerRoutes(ownerScope, tools) {
  for (const mount of mountsByOwner.get(ownerScope) ?? []) {
    mount.routes = tools === null ? null : projectRoutes(mount, tools);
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
    auth: source.upstreamAuth,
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
    if (!next || next.shareUpstreamWith || upstreamFingerprint(next) !== upstreamFingerprint(session.source)) {
      void closeSession(scope);
      continue;
    }
    session.source = next;
  }
  for (const scope of mounts.keys()) {
    if (!byScope.has(scope)) mounts.delete(scope);
  }
  for (const source of configuredSources) {
    const previous = mounts.get(source.scope);
    if (!previous || previous.source.shareUpstreamWith !== source.shareUpstreamWith ||
        !isDeepStrictEqual(previous.source.export, source.export)) {
      const mount = createMount(source);
      const tools = sessionsByScope.get(source.shareUpstreamWith || source.scope)?.tools;
      if (tools) mount.routes = projectRoutes(mount, tools);
      mounts.set(source.scope, mount);
    } else {
      previous.source = source;
    }
    if (!source.shareUpstreamWith && source.ensure?.restart && !sessionsByScope.has(source.scope)) {
      scheduleEnsuredRestart(source, { delayMs: 0 });
    }
  }
  mountsByOwner = Map.groupBy(mounts.values(), ({ source }) => source.shareUpstreamWith || source.scope);
}

export function getGatewayMcpSources() {
  return [...configuredSources];
}

export function getSourceByScope(scope) {
  return mounts.get(scope)?.source ?? null;
}

export function getGatewayToolRequiredScope(toolName) {
  return configuredSources.find(source => mounts.get(source.scope).routes?.has(toolName))?.scope ?? "";
}

// Before fetching any cold catalogs, reject only when all possible routes
// require a missing grant. Dispatch checks the selected route again.
export function gatewayToolRequiresScope(toolName, grantedScopes = [], exposedScopes = mounts.keys()) {
  let missing = "";
  for (const scope of exposedScopes) {
    const mount = mounts.get(scope);
    if (!mount || !couldExport(mount, toolName)) continue;
    if (mount.routes && !mount.routes.has(toolName)) continue;
    if (grantedScopes.includes(scope)) return "";
    missing ||= scope;
  }
  return missing;
}

function evictSession(session) {
  session.closed = true;
  if (sessionsByScope.get(session.source.scope) !== session) return false;
  sessionsByScope.delete(session.source.scope);
  updateOwnerRoutes(session.source.scope, null);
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
  const cold = config.sources.filter(source => mounts.get(source.scope).routes === null);
  const health = probe === false ? [] : await probeSources(cold);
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

/** Restart each selected upstream once. Report the mounts the caller selected. */
export async function restartGatewayMcpSessions({ scopes, probe = true } = {}) {
  const selected = selectSourcesForReload(configuredSources, scopes);
  const owners = new Set(selected.map(source => owningSource(source).scope));
  await Promise.all([...owners].map(closeSession));
  const health = probe === false ? [] : await probeSources(selected);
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

async function probeOwner(owner, timeoutMs) {
  const started = Date.now();
  const waitMs = timeoutMs ?? (owner.upstream?.type === "stdio" ? 30_000 : DEFAULT_HEALTH_TIMEOUT_MS);
  const url = describeUpstream(owner.upstream);
  let session;
  try {
    const tools = await withTimeout(
      (async () => {
        await ensureSession(owner, current => { session = current; });
        if (session.closed) throw new Error("Upstream closed during connection");
        return refreshUpstreamTools(session);
      })(),
      waitMs,
      `health probe timed out after ${waitMs}ms`,
    );
    if (session.closed) throw new Error("Upstream closed during catalog refresh");
    return { ok: true, url, ms: Date.now() - started, tools };
  } catch (error) {
    // A reload may have replaced this session while the probe was pending.
    if (session?.tools === null && !session.closed) await retireSession(session);
    return { ok: false, url, ms: Date.now() - started, tools: [], error: describeError(error) };
  }
}

function probeSources(sources, { timeoutMs, onResult } = {}) {
  const pending = new Map();
  return Promise.all(sources.map(async source => {
    const { scope, id } = source;
    let row;
    try {
      const owner = owningSource(source);
      if (!pending.has(owner.scope)) pending.set(owner.scope, probeOwner(owner, timeoutMs));
      const result = await pending.get(owner.scope);
      const mount = mounts.get(scope);
      const tools = result.ok && mount?.source === source && mount.routes
        ? [...mount.routes.keys()]
        : exportedToolNames(source, result.tools);
      row = { ...result, scope, id, tools };
    } catch (error) {
      row = { ok: false, scope, id, url: describeUpstream(source.upstream), ms: 0, tools: [], error: describeError(error) };
    }
    onResult?.(row);
    return row;
  }));
}

export async function probeGatewayMcpSourceHealth(source, options) {
  const [row] = await probeSources([source], options);
  return row;
}

export function probeAllGatewayMcpHealth({ timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, onResult } = {}) {
  return probeSources(configuredSources, { timeoutMs, onResult });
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

async function ensureSession(source, onSession) {
  source = owningSource(source);
  while (closingSessionsByScope.has(source.scope)) {
    await withTimeout(
      closingSessionsByScope.get(source.scope),
      10_000,
      `Previous gateway MCP upstream for ${source.scope} did not exit after shutdown`,
    );
    const current = getSourceByScope(source.scope);
    if (!current || current.shareUpstreamWith || upstreamFingerprint(current) !== upstreamFingerprint(source)) {
      throw new Error(`Gateway upstream for ${source.scope} changed during shutdown`);
    }
    source = current;
  }
  const existing = sessionsByScope.get(source.scope);
  if (existing?.client && !existing.closed) {
    onSession?.(existing);
    if (existing.connectPromise) await existing.connectPromise;
    return existing;
  }

  const transport = createUpstreamTransport(source);
  const client = new Client(
    { name: `${APP_NAME}-gateway`, version: APP_VERSION },
    { capabilities: {}, ...mcpTelemetryOptions() },
  );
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
  onSession?.(session);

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
      const tools = Array.isArray(listed?.tools) ? listed.tools : [];
      if (!session.closed && !isDeepStrictEqual(session.tools, tools)) {
        session.tools = tools;
        updateOwnerRoutes(session.source.scope, tools);
      }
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
  if (retireOnTimeout && isRequestTimeout(error) && session.source.ensure?.restart) {
    void retireSession(session, { restart: true });
  }

  const hint = session.source.ensure?.disconnectHint?.trim();
  if (session.closed && hint && error instanceof Error && !error.message.includes(hint)) {
    // Keep the original error instance (and therefore its code and data).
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
    // A relay: request() returns the upstream result as sent, where callTool()
    // would also check structuredContent against the tool's outputSchema. The
    // client that asked does that check itself.
    return await session.client.request({ method: "tools/call", params: request }, {
      timeout: session.source.requestTimeoutMs,
    });
  } catch (error) {
    // A tool may still be doing useful bounded external work. Its caller's
    // deadline is not evidence that the transport or process died; never kill
    // shared namespaces or replay the operation merely because its reply is late.
    throw handleUpstreamFailure(session, error, { retireOnTimeout: false });
  }
}

async function loadCatalog(source, forceRefresh) {
  const session = await ensureSession(source);
  if (session.tools !== null && !forceRefresh) return;
  try {
    await refreshUpstreamTools(session);
  } catch (error) {
    if (session.tools === null || session.closed || !isRequestTimeout(error)) throw error;
  }
}

// Only cold candidates block a call. A warm catalog stays usable during
// its single background refresh. Group shared mounts by connection owner.
function pendingCatalogs(scopes, name, forceRefresh = false) {
  let pending;
  for (const scope of scopes) {
    const mount = mounts.get(scope);
    if (!mount || (name !== undefined && !couldExport(mount, name))) continue;
    const owner = owningSource(mount.source);
    const session = sessionsByScope.get(owner.scope);
    if (mount.routes === null || forceRefresh) {
      pending ??= new Map();
      if (!pending.has(owner.scope)) pending.set(owner.scope, loadCatalog(owner, forceRefresh));
    } else if (!session.toolsRefreshPromise && Date.now() >= session.toolsRefreshAfter) {
      void refreshUpstreamTools(session).catch(() => {});
    }
  }
  return pending ? Promise.all(pending.values()) : null;
}

function availableRoutes(mount) {
  if (!mount.routes) throw new Error(`Gateway catalog unavailable for ${mount.source.scope}`);
  return mount.routes;
}

function checkConflict(route, source, previousScope) {
  if (route.conflict) {
    throw new Error(`Tool name conflict: "${route.descriptor.name}" exported twice by ${source.scope}.`);
  }
  if (previousScope !== undefined) {
    throw new Error(`Tool name conflict: "${route.descriptor.name}" exported by both ${previousScope} and ${source.scope}.`);
  }
}

export async function listGatewayToolsForScope(scope, { forceRefresh = false } = {}) {
  const pending = pendingCatalogs([scope], undefined, forceRefresh);
  if (pending) await pending;
  const mount = mounts.get(scope);
  if (!mount) return [];
  return Array.from(availableRoutes(mount).values(), route => {
    checkConflict(route, mount.source);
    return route.descriptor;
  });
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
 * The tools the exposed mount scopes advertise, as a tools/list result lists
 * them: each upstream tool's JSON Schema, annotations and _meta pass through
 * unchanged, with the mount's OAuth scope and origin added to _meta.
 * Throws if two exposed mounts export the same tool name.
 * @returns {Promise<{ tools: object[], scopeByTool: Map<string, string> }>}
 */
export async function listGatewayTools({ exposedScopes = [], enabledAuth = authEnabled } = {}) {
  const tools = [];
  const scopeByTool = new Map();
  const scopes = [...exposedScopes];
  const pending = pendingCatalogs(scopes);
  if (pending) await pending;
  for (const scope of scopes) {
    const mount = mounts.get(scope);
    if (!mount) continue;
    const { source } = mount;
    for (const route of availableRoutes(mount).values()) {
      const tool = route.descriptor;
      checkConflict(route, source, scopeByTool.get(tool.name));
      scopeByTool.set(tool.name, scope);
      tools.push({
        name: tool.name,
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : EMPTY_OBJECT_JSON_SCHEMA,
        ...(tool.outputSchema && typeof tool.outputSchema === "object" ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        _meta: {
          ...(tool._meta && typeof tool._meta === "object" ? tool._meta : {}),
          ...(enabledAuth ? toolMetaForScopes([scope]) : {}),
          gatewayMcp: { id: source.id, scope },
        },
      });
    }
  }
  return { tools, scopeByTool };
}

/**
 * Route a tools/call to the exposed mount that lists the tool. requireScope
 * throws when the caller's token lacks that mount's scope; a failure is
 * returned as an error result, as an MCP tool reports one.
 */
export async function callGatewayToolInScopes(name, args, { exposedScopes = [], requireScope = () => {} } = {}) {
  const pending = pendingCatalogs(exposedScopes, name);
  if (pending) await pending;
  let selected;
  let source;
  for (const scope of exposedScopes) {
    const mount = mounts.get(scope);
    if (!mount || !couldExport(mount, name)) continue;
    const route = availableRoutes(mount).get(name);
    if (!route) continue;
    checkConflict(route, mount.source, source?.scope);
    source = mount.source;
    selected = route;
  }
  if (!selected) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${name} not found`);
  try {
    requireScope(source.scope);
    const session = sessionsByScope.get(owningSource(source).scope);
    return await callUpstreamTool(session, upstreamToolRequest(source, selected.upstreamName, args));
  } catch (error) {
    console.error(`gateway MCP tools/call failed for ${source?.id}.${name}:`, error);
    return {
      isError: true,
      content: [{ type: "text", text: describeError(error) }],
    };
  }
}
