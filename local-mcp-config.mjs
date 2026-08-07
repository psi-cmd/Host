import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isBuiltinScopeName,
} from "./config.mjs";

export const DEFAULT_LOCAL_MCP_FILE = fileURLToPath(new URL("./local_mcp.json", import.meta.url));
export const REPO_ROOT = path.dirname(DEFAULT_LOCAL_MCP_FILE);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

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

function validateUpstream(upstream, sourceLabel) {
  if (!upstream || typeof upstream !== "object" || Array.isArray(upstream)) {
    throw new Error(`${sourceLabel}: upstream must be an object.`);
  }
  const type = assertNonEmptyString(upstream.type ?? "http", `${sourceLabel}.upstream.type`);
  if (type !== "http") {
    throw new Error(`${sourceLabel}: upstream.type "${type}" is not supported (v1 only allows "http").`);
  }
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

function validateExport(exportConfig, sourceLabel) {
  if (exportConfig == null) {
    return {
      allowTools: ["*"],
      serverInstructions: "",
      toolOverrides: {},
      mcpDirectTools: [],
      writeViaPageBridge: [],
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

  const toolOverrides = {};
  const rawOverrides = exportConfig.toolOverrides ?? {};
  if (typeof rawOverrides !== "object" || Array.isArray(rawOverrides)) {
    throw new Error(`${sourceLabel}: export.toolOverrides must be an object.`);
  }
  for (const [toolName, override] of Object.entries(rawOverrides)) {
    if (!override || typeof override !== "object" || Array.isArray(override)) {
      throw new Error(`${sourceLabel}: export.toolOverrides.${toolName} must be an object.`);
    }
    const annotations =
      override.annotations && typeof override.annotations === "object" && !Array.isArray(override.annotations)
        ? { ...override.annotations }
        : undefined;
    toolOverrides[toolName] = {
      ...(override.title != null ? { title: String(override.title) } : {}),
      ...(override.description != null ? { description: String(override.description) } : {}),
      ...(annotations ? { annotations } : {}),
    };
  }

  const mcpDirectTools = validateNameList(exportConfig.mcpDirectTools, `${sourceLabel}.export.mcpDirectTools`);
  const writeViaPageBridge = validateNameList(exportConfig.writeViaPageBridge, `${sourceLabel}.export.writeViaPageBridge`, {
    allowStar: true,
  });
  const exposedInReadme = validateNameList(
    exportConfig.exposedInReadme,
    `${sourceLabel}.export.exposedInReadme`,
  );

  // 可选命名空间前缀: ChatGPT 侧工具名 = toolNamePrefix + 上游名 (如 "portal.")
  const toolNamePrefix = exportConfig.toolNamePrefix == null ? "" : String(exportConfig.toolNamePrefix);
  if (toolNamePrefix && !/^[A-Za-z0-9._-]+$/.test(toolNamePrefix)) {
    throw new Error(
      `${sourceLabel}: export.toolNamePrefix "${toolNamePrefix}" contains invalid characters (allowed: A-Za-z0-9._-).`,
    );
  }

  return {
    allowTools,
    serverInstructions,
    toolOverrides,
    mcpDirectTools,
    writeViaPageBridge,
    exposedInReadme,
    toolNamePrefix,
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

/**
 * Parse and validate local_mcp.json contents.
 * Each source must declare an explicit mount `scope` that does not collide with
 * builtin scopes/aliases or with another source's mount scope.
 */
export function parseLocalMcpConfig(raw, { filePath = "local_mcp.json" } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${filePath}: root must be an object.`);
  }

  const sourcesRaw = raw.sources;
  if (!Array.isArray(sourcesRaw)) {
    throw new Error(`${filePath}: "sources" must be an array.`);
  }

  const configDir = path.dirname(path.resolve(filePath));
  const seenIds = new Set();
  const seenScopes = new Set();
  const sources = [];

  for (let index = 0; index < sourcesRaw.length; index += 1) {
    const entry = sourcesRaw[index];
    const sourceLabel = `${filePath} sources[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${sourceLabel} must be an object.`);
    }

    const id = assertNonEmptyString(entry.id, `${sourceLabel}.id`);
    if (seenIds.has(id)) {
      throw new Error(`${filePath}: duplicate source id "${id}".`);
    }
    seenIds.add(id);

    const scope = assertNonEmptyString(entry.scope, `${sourceLabel}.scope`);
    if (isBuiltinScopeName(scope)) {
      throw new Error(
        `${sourceLabel}: mount scope "${scope}" collides with a builtin OAuth scope or alias.`,
      );
    }
    if (seenScopes.has(scope)) {
      throw new Error(`${filePath}: duplicate mount scope "${scope}" across sources.`);
    }
    seenScopes.add(scope);

    const exportConfig = validateExport(entry.export, sourceLabel);
    const readmeFirstPath = validateReadmeFirst(entry.README_FIRST, sourceLabel, { configDir });
    if (readmeFirstPath && exportConfig.writeViaPageBridge.length === 0) {
      throw new Error(
        `${sourceLabel}: README_FIRST requires export.writeViaPageBridge (e.g. ["*"] or an explicit write-tool list).`,
      );
    }

    sources.push({
      id,
      title: entry.title != null ? String(entry.title) : id,
      scope,
      README_FIRST: readmeFirstPath,
      upstream: validateUpstream(entry.upstream, sourceLabel),
      upstreamAuth: validateUpstreamAuth(entry.upstreamAuth, sourceLabel),
      export: exportConfig,
    });
  }

  return { sources, filePath };
}

export function loadLocalMcpConfigFile(filePath = process.env.MCP_LOCAL_MCP_FILE || DEFAULT_LOCAL_MCP_FILE) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return { sources: [], filePath: resolved, missing: true };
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
  return { ...parseLocalMcpConfig(raw, { filePath: resolved }), missing: false };
}

export function toolAllowedByExport(exportConfig, toolName) {
  const allowTools = exportConfig?.allowTools ?? ["*"];
  if (allowTools.includes("*")) return true;
  return allowTools.includes(toolName);
}

/** True when this tool should stay on ChatGPT-facing MCP (not page-bridge writes). */
export function toolExposedOnMcp(exportConfig, toolName) {
  if (!toolAllowedByExport(exportConfig, toolName)) return false;
  if (toolName === "README_FIRST" || toolName === "GET_FUNCTION_SCHEMA") return true;
  if (toolIsPageBridgeWrite(exportConfig, toolName)) return false;
  const direct = exportConfig?.mcpDirectTools ?? [];
  if (direct.length > 0) return direct.includes(toolName);
  return true;
}

/** True when userscript/page-bridge may invoke this as a frontend write tool. */
export function toolIsPageBridgeWrite(exportConfig, toolName) {
  if (!toolAllowedByExport(exportConfig, toolName)) return false;
  if (toolName === "README_FIRST" || toolName === "GET_FUNCTION_SCHEMA") return false;
  const writes = exportConfig?.writeViaPageBridge ?? [];
  if (writes.length === 0) return false;
  if (writes.includes("*")) {
    const direct = exportConfig?.mcpDirectTools ?? [];
    return !direct.includes(toolName);
  }
  return writes.includes(toolName);
}

export function readReadmeFirstFile(source) {
  if (!source?.README_FIRST) {
    throw new Error(`Source "${source?.id || "?"}" has no README_FIRST file.`);
  }
  return fs.readFileSync(source.README_FIRST, "utf8");
}
