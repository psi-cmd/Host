import fs from "node:fs";
import path from "node:path";
import {
  isBuiltinScopeName,
} from "../../config.mjs";
import {
  assertNonEmptyString,
  interpolateEnvValue,
  parseStdioCommandSpec,
  validateStringMap,
} from "../../mcp-config-common.mjs";
import { operatorPath } from "../../operator-root.mjs";

export const DEFAULT_GATEWAY_MCP_FILE = operatorPath("gateway_mcp.json");
export const REPO_ROOT = path.dirname(DEFAULT_GATEWAY_MCP_FILE);
// Transitional: the file was called local_mcp.json and the variable
// MCP_LOCAL_MCP_FILE. Both still work until deployments have moved.
export const LEGACY_LOCAL_MCP_FILE = operatorPath("local_mcp.json");

/** The gateway mount config to read: explicit env, then gateway_mcp.json, then the legacy name. */
export function gatewayMcpConfigPath({ env = process.env, exists = fs.existsSync, warn = console.warn } = {}) {
  const explicit = String(env.MCP_GATEWAY_MCP_FILE || env.MCP_LOCAL_MCP_FILE || "").trim();
  if (explicit) return explicit;
  if (!exists(DEFAULT_GATEWAY_MCP_FILE) && exists(LEGACY_LOCAL_MCP_FILE)) {
    warn(`Reading legacy ${LEGACY_LOCAL_MCP_FILE}; rename it to ${path.basename(DEFAULT_GATEWAY_MCP_FILE)}.`);
    return LEGACY_LOCAL_MCP_FILE;
  }
  return DEFAULT_GATEWAY_MCP_FILE;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function validateNameList(value, label, { allowStar = false } = {}) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array.`);
  }
  return value.map((name, index) => {
    const text = assertNonEmptyString(name, `${label}[${index}]`);
    if (!allowStar && text === "*") {
      throw new Error(`${label}[${index}] must not be "*".`);
    }
    return text;
  });
}

function inferUpstreamType(upstream) {
  if (typeof upstream.type === "string" && upstream.type.trim()) return upstream.type.trim();
  if (upstream.command) return "stdio";
  if (upstream.url) return "http";
  throw new Error("upstream must set type, or include command (stdio) or url (http).");
}

function validateHttpUpstream(upstream, sourceLabel) {
  const urlText = assertNonEmptyString(upstream.url, `${sourceLabel}.upstream.url`);
  let url;
  try {
    url = new URL(urlText);
  } catch {
    throw new Error(`${sourceLabel}: upstream.url is not a valid URL: ${urlText}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${sourceLabel}: upstream.url must use http: or https:.`);
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(
      `${sourceLabel}: upstream.url host must be loopback (127.0.0.1, localhost, or ::1); got "${url.hostname}".`,
    );
  }
  return { type: "http", url: url.href };
}

function validateHttpForwards(value, filePath) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(`${filePath}: "httpForwards" must be an array.`);
  const seenPaths = new Set();
  return value.map((entry, index) => {
    const label = `${filePath} httpForwards[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${label} must be an object.`);
    }
    const publicPath = assertNonEmptyString(entry.path, `${label}.path`);
    if (!publicPath.startsWith("/") || publicPath.includes("?") || publicPath.includes("#")) {
      throw new Error(`${label}.path must be an absolute URL path without query or fragment.`);
    }
    const normalizedPath = publicPath.length > 1 ? publicPath.replace(/\/+$/, "") : publicPath;
    if (seenPaths.has(normalizedPath)) throw new Error(`${filePath}: duplicate HTTP forward path ${JSON.stringify(normalizedPath)}.`);
    seenPaths.add(normalizedPath);

    const upstreamText = assertNonEmptyString(entry.upstream, `${label}.upstream`);
    let upstream;
    try {
      upstream = new URL(upstreamText);
    } catch {
      throw new Error(`${label}.upstream is not a valid URL: ${upstreamText}`);
    }
    if (upstream.protocol !== "http:") throw new Error(`${label}.upstream must use http:.`);
    if (!LOOPBACK_HOSTS.has(upstream.hostname.toLowerCase())) {
      throw new Error(`${label}.upstream host must be loopback; got ${JSON.stringify(upstream.hostname)}.`);
    }
    if (upstream.pathname !== "/" || upstream.search || upstream.hash) {
      throw new Error(`${label}.upstream must name only a loopback HTTP origin; request paths are preserved.`);
    }
    if (entry.stripPrefix != null && typeof entry.stripPrefix !== "boolean") {
      throw new Error(`${label}.stripPrefix must be a boolean.`);
    }
    return {
      path: normalizedPath,
      upstream: upstream.origin,
      ...(entry.stripPrefix != null ? { stripPrefix: entry.stripPrefix } : {}),
    };
  });
}

function validateStdioUpstream(upstream, sourceLabel, { configDir }) {
  return { type: "stdio", ...parseStdioCommandSpec(upstream, `${sourceLabel}.upstream`, configDir) };
}

function validateUpstream(upstream, sourceLabel, { configDir }) {
  if (!upstream || typeof upstream !== "object" || Array.isArray(upstream)) {
    throw new Error(`${sourceLabel}: upstream must be an object.`);
  }
  let type;
  try {
    type = inferUpstreamType(upstream);
  } catch (error) {
    throw new Error(`${sourceLabel}: ${error.message}`);
  }
  if (type === "http") return validateHttpUpstream(upstream, sourceLabel);
  if (type === "stdio") return validateStdioUpstream(upstream, sourceLabel, { configDir });
  throw new Error(`${sourceLabel}: upstream.type "${type}" is not supported (allowed: "http", "stdio").`);
}

/** Human-readable locator for logs; never includes env values. */
export function describeUpstream(upstream) {
  if (!upstream) return "";
  if (upstream.type === "stdio") {
    const args = Array.isArray(upstream.args) ? upstream.args.join(" ") : "";
    return args ? `stdio:${upstream.command} ${args}` : `stdio:${upstream.command}`;
  }
  return upstream.url || "";
}

function validateUpstreamAuth(upstreamAuth, sourceLabel) {
  if (upstreamAuth == null) return { type: "none" };
  if (typeof upstreamAuth !== "object" || Array.isArray(upstreamAuth)) {
    throw new Error(`${sourceLabel}: upstreamAuth must be an object.`);
  }
  const type = assertNonEmptyString(upstreamAuth.type ?? "none", `${sourceLabel}.upstreamAuth.type`);
  if (type === "none") return { type: "none" };
  if (type === "bearer") {
    const token = assertNonEmptyString(upstreamAuth.token, `${sourceLabel}.upstreamAuth.token`);
    return { type: "bearer", token };
  }
  if (type === "header") {
    const name = assertNonEmptyString(upstreamAuth.name, `${sourceLabel}.upstreamAuth.name`);
    const value = assertNonEmptyString(upstreamAuth.value, `${sourceLabel}.upstreamAuth.value`);
    return { type: "header", name, value };
  }
  throw new Error(`${sourceLabel}: upstreamAuth.type "${type}" is not supported.`);
}

const ANNOTATION_HINT_KEYS = new Set([
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
]);

function validateAnnotations(annotations, label) {
  if (annotations == null) return undefined;
  if (typeof annotations !== "object" || Array.isArray(annotations)) {
    throw new Error(`${label} must be an object.`);
  }
  const out = {};
  for (const [key, value] of Object.entries(annotations)) {
    if (!ANNOTATION_HINT_KEYS.has(key)) {
      throw new Error(
        `${label}.${key} is not supported (allowed: ${[...ANNOTATION_HINT_KEYS].join(", ")}).`,
      );
    }
    if (typeof value !== "boolean") {
      throw new Error(`${label}.${key} must be a boolean.`);
    }
    out[key] = value;
  }
  return out;
}

function validateToolOverrides(rawOverrides, sourceLabel) {
  const toolOverrides = {};
  if (rawOverrides == null) return toolOverrides;
  if (typeof rawOverrides !== "object" || Array.isArray(rawOverrides)) {
    throw new Error(`${sourceLabel}: export.toolOverrides must be an object.`);
  }
  for (const [toolName, override] of Object.entries(rawOverrides)) {
    if (!override || typeof override !== "object" || Array.isArray(override)) {
      throw new Error(`${sourceLabel}: export.toolOverrides.${toolName} must be an object.`);
    }
    const label = `${sourceLabel}.export.toolOverrides.${toolName}`;
    const annotations = validateAnnotations(override.annotations, `${label}.annotations`);
    let description;
    if (override.description != null) {
      if (typeof override.description === "string") {
        description = override.description;
      } else if (typeof override.description === "object") {
        // Allow JSON object "call instructions" payloads; stringify for MCP description text.
        description = JSON.stringify(override.description, null, 2);
      } else {
        throw new Error(`${label}.description must be a string or JSON object.`);
      }
    }
    let inputSchema;
    if (override.inputSchema != null) {
      if (typeof override.inputSchema !== "object" || Array.isArray(override.inputSchema)) {
        throw new Error(`${label}.inputSchema must be a JSON object.`);
      }
      inputSchema = { ...override.inputSchema };
    }
    let outputSchema;
    if (override.outputSchema != null) {
      if (typeof override.outputSchema !== "object" || Array.isArray(override.outputSchema)) {
        throw new Error(`${label}.outputSchema must be a JSON object.`);
      }
      outputSchema = { ...override.outputSchema };
    }
    let northboundName;
    if (override.name != null) {
      northboundName = assertNonEmptyString(override.name, `${label}.name`);
      if (northboundName !== toolName && rawOverrides[northboundName]) {
        throw new Error(`${label}.name "${northboundName}" collides with another toolOverrides key.`);
      }
    }
    let argMap;
    if (override.argMap != null) {
      if (typeof override.argMap !== "object" || Array.isArray(override.argMap)) {
        throw new Error(`${label}.argMap must be an object of northboundArg → upstreamArg strings.`);
      }
      argMap = {};
      for (const [from, to] of Object.entries(override.argMap)) {
        argMap[assertNonEmptyString(from, `${label}.argMap key`)] = assertNonEmptyString(
          String(to),
          `${label}.argMap.${from}`,
        );
      }
    }
    toolOverrides[toolName] = {
      ...(northboundName ? { name: northboundName } : {}),
      ...(override.title != null ? { title: String(override.title) } : {}),
      ...(description != null ? { description } : {}),
      ...(annotations ? { annotations } : {}),
      ...(inputSchema ? { inputSchema } : {}),
      ...(outputSchema ? { outputSchema } : {}),
      ...(argMap ? { argMap } : {}),
    };
  }
  const usedNorthbound = new Set();
  for (const [upstream, override] of Object.entries(toolOverrides)) {
    const north = override.name || upstream;
    if (usedNorthbound.has(north)) {
      throw new Error(`${sourceLabel}: export.toolOverrides maps two tools onto northbound name "${north}".`);
    }
    usedNorthbound.add(north);
  }
  return toolOverrides;
}

function validateExport(exportConfig, sourceLabel) {
  if (exportConfig == null) {
    return {
      allowTools: ["*"],
      serverInstructions: "",
      toolOverrides: {},
      mcpDirectTools: [],
      writeViaPageBridge: [],
      passWriteTools: [],
      exposedInReadme: [],
    };
  }
  if (typeof exportConfig !== "object" || Array.isArray(exportConfig)) {
    throw new Error(`${sourceLabel}: export must be an object.`);
  }
  let allowTools = exportConfig.allowTools ?? ["*"];
  if (!Array.isArray(allowTools) || allowTools.length === 0) {
    throw new Error(`${sourceLabel}: export.allowTools must be a non-empty array.`);
  }
  allowTools = allowTools.map((name, index) =>
    assertNonEmptyString(name, `${sourceLabel}.export.allowTools[${index}]`),
  );

  const serverInstructions =
    exportConfig.serverInstructions == null ? "" : String(exportConfig.serverInstructions);

  const toolOverrides = validateToolOverrides(exportConfig.toolOverrides, sourceLabel);
  const mcpDirectTools = validateNameList(exportConfig.mcpDirectTools, `${sourceLabel}.export.mcpDirectTools`);
  const writeViaPageBridge = validateNameList(exportConfig.writeViaPageBridge, `${sourceLabel}.export.writeViaPageBridge`, {
    allowStar: true,
  });
  const passWriteTools = validateNameList(exportConfig.passWriteTools, `${sourceLabel}.export.passWriteTools`);
  const exposedInReadme = validateNameList(
    exportConfig.exposedInReadme,
    `${sourceLabel}.export.exposedInReadme`,
  );

  return {
    allowTools,
    serverInstructions,
    toolOverrides,
    mcpDirectTools,
    writeViaPageBridge,
    passWriteTools,
    exposedInReadme,
  };
}

function validateReadmeFirst(readmeFirst, sourceLabel, { configDir }) {
  if (readmeFirst == null || readmeFirst === "") return "";
  const relative = assertNonEmptyString(readmeFirst, `${sourceLabel}.README_FIRST`);
  const resolved = path.resolve(configDir, relative);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`${sourceLabel}: README_FIRST file not found: ${resolved}`);
  }
  return resolved;
}

function parseGatewayMcpSource(entry, index, { filePath, configDir, seenIds, seenScopes }) {
  const sourceLabel = `${filePath} sources[${index}]`;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`${sourceLabel} must be an object.`);
  }

  const id = assertNonEmptyString(entry.id, `${sourceLabel}.id`);
  if (seenIds.has(id)) {
    throw new Error(`${filePath}: duplicate source id "${id}".`);
  }

  const scope = assertNonEmptyString(entry.scope, `${sourceLabel}.scope`);
  if (isBuiltinScopeName(scope)) {
    throw new Error(
      `${sourceLabel}: mount scope "${scope}" collides with a builtin OAuth scope or alias.`,
    );
  }
  if (seenScopes.has(scope)) {
    throw new Error(`${filePath}: duplicate mount scope "${scope}" across sources.`);
  }

  let exportRaw = entry.export;
  if (entry.toolOverrides != null) {
    if (exportRaw == null) exportRaw = {};
    if (typeof exportRaw !== "object" || Array.isArray(exportRaw)) {
      throw new Error(`${sourceLabel}: export must be an object.`);
    }
    if (exportRaw.toolOverrides != null) {
      throw new Error(`${sourceLabel}: put toolOverrides under export only, not also at the source root.`);
    }
    exportRaw = { ...exportRaw, toolOverrides: entry.toolOverrides };
  }
  const exportConfig = validateExport(exportRaw, sourceLabel);
  const readmeFirstPath = validateReadmeFirst(entry.README_FIRST, sourceLabel, { configDir });
  if (readmeFirstPath && exportConfig.writeViaPageBridge.length === 0) {
    throw new Error(
      `${sourceLabel}: README_FIRST requires export.writeViaPageBridge (e.g. ["*"] or an explicit write-tool list).`,
    );
  }

  const parsedUpstream = validateUpstream(entry.upstream, sourceLabel, { configDir });
  const requestTimeoutMs = entry.requestTimeoutMs;
  if (requestTimeoutMs !== undefined &&
      (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0 || requestTimeoutMs > 2_147_483_647)) {
    throw new Error(`${sourceLabel}.requestTimeoutMs must be a positive integer no greater than 2147483647.`);
  }
  const upstreamAuth = validateUpstreamAuth(entry.upstreamAuth, sourceLabel);
  let ensure = null;
  if (entry.ensure != null) {
    if (typeof entry.ensure !== "object" || Array.isArray(entry.ensure)) {
      throw new Error(`${sourceLabel}: ensure must be an object.`);
    }
    const restart = entry.ensure.restart ?? true;
    if (typeof restart !== "boolean") {
      throw new Error(`${sourceLabel}: ensure.restart must be a boolean.`);
    }
    const disconnectHint = entry.ensure.disconnectHint ?? "";
    if (typeof disconnectHint !== "string") {
      throw new Error(`${sourceLabel}: ensure.disconnectHint must be a string.`);
    }
    if (restart && parsedUpstream.type !== "stdio") {
      throw new Error(
        `${sourceLabel}: ensure.restart is only supported for gateway-owned stdio upstreams.`,
      );
    }
    ensure = { restart, disconnectHint };
  }
  if (parsedUpstream.type === "stdio" && upstreamAuth.type !== "none") {
    throw new Error(
      `${sourceLabel}: stdio upstream does not use upstreamAuth; put secrets in upstream.env (or \u0024{ENV} interpolation).`,
    );
  }

  const source = {
    id,
    title: entry.title != null ? String(entry.title) : id,
    scope,
    shareUpstreamWith: entry.shareUpstreamWith == null
      ? ""
      : assertNonEmptyString(entry.shareUpstreamWith, `${sourceLabel}.shareUpstreamWith`),
    ensure,
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    upstreamMeta: validateUpstreamMeta(entry.upstreamMeta, sourceLabel),
    README_FIRST: readmeFirstPath,
    upstream: parsedUpstream,
    upstreamAuth,
    export: exportConfig,
  };
  seenIds.add(id);
  seenScopes.add(scope);
  return source;
}

// Opaque per-mount request metadata; the gateway forwards it as tools/call _meta.
function validateUpstreamMeta(raw, sourceLabel) {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${sourceLabel}: upstreamMeta must be an object.`);
  }
  return Object.keys(raw).length ? JSON.parse(JSON.stringify(raw)) : null;
}

/**
 * Parse and validate gateway_mcp.json contents.
 * Each source must declare an explicit mount `scope` that does not collide with
 * builtin scopes/aliases or with another source's mount scope.
 */
export function parseGatewayMcpConfig(raw, { filePath = "gateway_mcp.json", onSourceError } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${filePath}: root must be an object.`);
  }

  const sourcesRaw = raw.sources;
  if (!Array.isArray(sourcesRaw)) {
    throw new Error(`${filePath}: "sources" must be an array.`);
  }

  const httpForwards = validateHttpForwards(raw.httpForwards, filePath);

  const configDir = path.dirname(path.resolve(filePath));
  const seenIds = new Set();
  const seenScopes = new Set();
  const sources = [];

  for (let index = 0; index < sourcesRaw.length; index += 1) {
    try {
      sources.push(parseGatewayMcpSource(sourcesRaw[index], index, {
        filePath,
        configDir,
        seenIds,
        seenScopes,
      }));
    } catch (error) {
      if (typeof onSourceError !== "function") throw error;
      onSourceError(error);
    }
  }

  for (const source of sources) {
    if (!source.shareUpstreamWith) continue;
    const owner = sources.find((candidate) => candidate.scope === source.shareUpstreamWith);
    if (!owner || owner === source || owner.shareUpstreamWith) {
      throw new Error(`${filePath}: ${source.scope}.shareUpstreamWith must name another owning mount scope.`);
    }
    if (source.ensure?.restart) {
      throw new Error(`${filePath}: ${source.scope} shares an upstream; configure ensure.restart on ${owner.scope} only.`);
    }
    if (JSON.stringify(source.upstream) !== JSON.stringify(owner.upstream) ||
        JSON.stringify(source.upstreamAuth) !== JSON.stringify(owner.upstreamAuth)) {
      throw new Error(`${filePath}: ${source.scope} must use the same upstream and authentication as ${owner.scope}.`);
    }
  }

  return { sources, httpForwards, filePath };
}

export function loadGatewayMcpConfigFile(
  filePath = gatewayMcpConfigPath(),
  { onSourceError } = {},
) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return { sources: [], httpForwards: [], filePath: resolved, missing: true };
  }
  let rawText;
  try {
    rawText = fs.readFileSync(resolved, "utf8");
  } catch (error) {
    throw new Error(`Failed to read ${resolved}: ${error.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Failed to parse ${resolved} as JSON: ${error.message}`);
  }
  return { ...parseGatewayMcpConfig(raw, { filePath: resolved, onSourceError }), missing: false };
}

export function loadOptionalGatewayMcpConfigFile(
  filePath = gatewayMcpConfigPath(),
  { warn = console.warn } = {},
) {
  const resolved = path.resolve(filePath);
  try {
    return loadGatewayMcpConfigFile(resolved, {
      onSourceError(error) {
        const detail = error instanceof Error ? error.message : String(error);
        warn(`gateway MCP source failed at ${resolved}; skipping source: ${detail}`);
      },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(`gateway MCP config failed at ${resolved}; continuing without optional mounts or forwards: ${detail}`);
    return { sources: [], httpForwards: [], filePath: resolved, missing: false };
  }
}

export function toolAllowedByExport(exportConfig, toolName) {
  const allowTools = exportConfig?.allowTools ?? ["*"];
  if (allowTools.includes("*")) return true;
  return allowTools.includes(toolName);
}

/** True when this write tool is explicitly passed through ChatGPT MCP (not page-bridge). */
export function toolIsPassWrite(exportConfig, toolName) {
  if (!toolAllowedByExport(exportConfig, toolName)) return false;
  if (toolName === "README_FIRST" || toolName === "GET_FUNCTION_SCHEMA") return false;
  return (exportConfig?.passWriteTools ?? []).includes(toolName);
}

/** True when this tool should stay on ChatGPT-facing MCP (not page-bridge writes). */
export function toolExposedOnMcp(exportConfig, toolName) {
  if (!toolAllowedByExport(exportConfig, toolName)) return false;
  if (toolName === "README_FIRST" || toolName === "GET_FUNCTION_SCHEMA") return true;
  if (toolIsPassWrite(exportConfig, toolName)) return true;
  if (toolIsPageBridgeWrite(exportConfig, toolName)) return false;
  const direct = exportConfig?.mcpDirectTools ?? [];
  if (direct.length > 0) return direct.includes(toolName);
  return true;
}

/** True when userscript/page-bridge may invoke this as a frontend write tool. */
export function toolIsPageBridgeWrite(exportConfig, toolName) {
  if (!toolAllowedByExport(exportConfig, toolName)) return false;
  if (toolName === "README_FIRST" || toolName === "GET_FUNCTION_SCHEMA") return false;
  if (toolIsPassWrite(exportConfig, toolName)) return false;
  const writes = exportConfig?.writeViaPageBridge ?? [];
  if (writes.length === 0) return false;
  if (writes.includes("*")) {
    const direct = exportConfig?.mcpDirectTools ?? [];
    return !direct.includes(toolName);
  }
  return writes.includes(toolName);
}

/** ChatGPT-facing tool name; falls back to the upstream name. */
export function northboundToolName(source, upstreamName) {
  return source?.export?.toolOverrides?.[upstreamName]?.name || upstreamName;
}

/** Resolve a ChatGPT-facing name back to the upstream tool name for this source. */
export function resolveUpstreamToolName(source, northboundName) {
  const overrides = source?.export?.toolOverrides ?? {};
  if (overrides[northboundName]) return northboundName;
  for (const [upstreamName, override] of Object.entries(overrides)) {
    if (override?.name === northboundName) return upstreamName;
  }
  return northboundName;
}

/** Map ChatGPT-facing argument keys onto upstream keys (`argMap`: northbound → upstream). */
export function remapToolArguments(source, upstreamName, args = {}) {
  const argMap = source?.export?.toolOverrides?.[upstreamName]?.argMap;
  if (!argMap || !args || typeof args !== "object" || Array.isArray(args)) return args ?? {};
  const out = { ...args };
  for (const [from, to] of Object.entries(argMap)) {
    if (from === to) continue;
    if (!Object.prototype.hasOwnProperty.call(out, from)) continue;
    if (!Object.prototype.hasOwnProperty.call(out, to)) out[to] = out[from];
    delete out[from];
  }
  return out;
}

export function readReadmeFirstFile(source) {
  if (!source?.README_FIRST) {
    throw new Error(`Source "${source?.id || "?"}" has no README_FIRST file.`);
  }
  return fs.readFileSync(source.README_FIRST, "utf8");
}
