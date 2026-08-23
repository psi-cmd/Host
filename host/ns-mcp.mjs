import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const DEFAULT_HOST_MCP_FILE = fileURLToPath(new URL("../host_mcp.json", import.meta.url));

const WIN_STDIO_COMMANDS = {
  npx: "npx.cmd",
  npm: "npm.cmd",
  pnpm: "pnpm.cmd",
  yarn: "yarn.cmd",
};

/** @type {{ servers: Map<string, object> } | null} */
let loadedConfig = null;
/** @type {Map<string, { spec: object, client: Client, transport: object, connectPromise?: Promise<void> }>} */
const clients = new Map();

function resolveStdioCommand(command) {
  if (process.platform !== "win32") return command;
  return WIN_STDIO_COMMANDS[command] ?? command;
}

function interpolateEnvValue(value, label) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
    const fromEnv = process.env[name];
    if (fromEnv == null || fromEnv === "") {
      throw new Error(`${label} references missing environment variable ${name}.`);
    }
    return fromEnv;
  });
}

function validateStringMap(value, label, { interpolate = true } = {}) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object of string values.`);
  }
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) throw new Error(`${label} keys must be non-empty strings.`);
    if (typeof entry !== "string") throw new Error(`${label}.${key} must be a string.`);
    out[key] = interpolate ? interpolateEnvValue(entry, `${label}.${key}`) : entry;
  }
  return out;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function parseReadmeFirst(name, spec, configDir) {
  if (spec.README_FIRST == null || spec.README_FIRST === "") return "";
  const raw = interpolateEnvValue(
    assertNonEmptyString(spec.README_FIRST, `mcpServers.${name}.README_FIRST`),
    `mcpServers.${name}.README_FIRST`,
  );
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(configDir, raw);
}

function parseStdioServer(name, spec, configDir) {
  const command = assertNonEmptyString(spec.command, `mcpServers.${name}.command`);
  let args = [];
  if (spec.args != null) {
    if (!Array.isArray(spec.args)) throw new Error(`mcpServers.${name}.args must be an array of strings.`);
    args = spec.args.map((arg, index) =>
      assertNonEmptyString(String(arg), `mcpServers.${name}.args[${index}]`),
    );
  }
  const env = validateStringMap(spec.env, `mcpServers.${name}.env`);
  let cwd = "";
  if (spec.cwd != null && spec.cwd !== "") {
    cwd = path.resolve(configDir, assertNonEmptyString(spec.cwd, `mcpServers.${name}.cwd`));
  }
  return { name, type: "stdio", command, args, env, cwd, readmeFirst: parseReadmeFirst(name, spec, configDir) };
}

function parseHttpServer(name, spec, configDir) {
  const urlText = assertNonEmptyString(spec.url, `mcpServers.${name}.url`);
  let url;
  try {
    url = new URL(urlText);
  } catch {
    throw new Error(`mcpServers.${name}.url is not a valid URL: ${urlText}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`mcpServers.${name}.url must use http: or https:.`);
  }
  const headers = {
    ...validateStringMap(spec.http_headers, `mcpServers.${name}.http_headers`),
    ...validateStringMap(spec.headers, `mcpServers.${name}.headers`),
  };
  const bearerEnv = spec.bearer_token_env_var;
  if (bearerEnv != null && String(bearerEnv).trim()) {
    const envName = String(bearerEnv).trim();
    const token = process.env[envName];
    if (!token) {
      throw new Error(`mcpServers.${name}.bearer_token_env_var ${envName} is missing.`);
    }
    if (!headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return { name, type: "http", url: url.href, headers, readmeFirst: parseReadmeFirst(name, spec, configDir) };
}

export function parseHostMcpConfig(raw, { configDir = process.cwd() } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("host MCP config must be an object with mcpServers.");
  }
  const servers = raw.mcpServers;
  if (servers == null) return [];
  if (typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error("mcpServers must be an object of server entries.");
  }
  const out = [];
  for (const [name, spec] of Object.entries(servers)) {
    const serverName = assertNonEmptyString(name, "mcpServers key");
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw new Error(`mcpServers.${serverName} must be an object.`);
    }
    if (spec.enabled === false) continue;
    const typeRaw = typeof spec.type === "string" ? spec.type.trim().toLowerCase() : "";
    if (typeRaw === "sse") {
      throw new Error(`mcpServers.${serverName}: type "sse" is not supported; use url with streamable HTTP.`);
    }
    const hasCommand = spec.command != null && String(spec.command).trim() !== "";
    const hasUrl = spec.url != null && String(spec.url).trim() !== "";
    if (hasCommand && hasUrl) {
      throw new Error(`mcpServers.${serverName}: set command or url, not both.`);
    }
    if (typeRaw === "stdio" || (!typeRaw && hasCommand)) {
      out.push(parseStdioServer(serverName, spec, configDir));
      continue;
    }
    if (typeRaw === "http" || typeRaw === "streamable-http" || (!typeRaw && hasUrl)) {
      out.push(parseHttpServer(serverName, spec, configDir));
      continue;
    }
    throw new Error(`mcpServers.${serverName} must set command (stdio) or url (http).`);
  }
  return out;
}

function serversToMap(servers) {
  const map = new Map();
  for (const spec of servers) map.set(spec.name, spec);
  return map;
}

function loadConfigFromFile() {
  const file = process.env.HOST_MCP_FILE || DEFAULT_HOST_MCP_FILE;
  if (!fs.existsSync(file)) return { servers: new Map() };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Failed to read host MCP config ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    servers: serversToMap(parseHostMcpConfig(raw, { configDir: path.dirname(path.resolve(file)) })),
  };
}

function ensureConfig() {
  if (!loadedConfig) loadedConfig = loadConfigFromFile();
  return loadedConfig;
}

export function listHostMcpServerNames() {
  return [...ensureConfig().servers.keys()];
}

export async function setHostMcpConfigForTest(raw, { configDir = process.cwd() } = {}) {
  await closeAllHostMcpClients();
  if (raw == null) {
    loadedConfig = { servers: new Map() };
    return;
  }
  loadedConfig = { servers: serversToMap(parseHostMcpConfig(raw, { configDir })) };
}

function drainStderr(transport) {
  const stream = transport?.stderr;
  if (!stream || typeof stream.on !== "function") return;
  stream.setEncoding("utf8");
  stream.on("data", () => {});
}

function createTransport(spec) {
  if (spec.type === "stdio") {
    const transport = new StdioClientTransport({
      command: resolveStdioCommand(spec.command),
      args: spec.args ?? [],
      env: spec.env ?? {},
      cwd: spec.cwd || undefined,
      stderr: "pipe",
    });
    drainStderr(transport);
    return transport;
  }
  return new StreamableHTTPClientTransport(new URL(spec.url), {
    requestInit: {
      headers: spec.headers ?? {},
    },
  });
}

async function ensureClient(name) {
  const spec = ensureConfig().servers.get(name);
  if (!spec) throw missingServerError(name);
  const existing = clients.get(name);
  if (existing?.client) {
    if (existing.connectPromise) await existing.connectPromise;
    return existing;
  }
  const transport = createTransport(spec);
  const client = new Client({ name: "js-shell-host", version: "0.1.0" }, { capabilities: {} });
  const session = { spec, client, transport, connectPromise: null };
  clients.set(name, session);
  session.connectPromise = client.connect(transport);
  try {
    await session.connectPromise;
  } catch (error) {
    clients.delete(name);
    try {
      await client.close();
    } catch {
      // ignore
    }
    throw new Error(
      `Failed to connect host MCP server ${JSON.stringify(name)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    session.connectPromise = null;
  }
  return session;
}

function unwrapToolResult(result, toolName) {
  if (result?.isError) {
    const text = (result.content || [])
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
      .join("\n");
    throw new Error(`MCP ${toolName} failed${text ? `: ${text}` : ""}`);
  }
  if (result?.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent;
  }
  const texts = (result.content || []).filter((part) => part?.type === "text").map((part) => part.text);
  if (texts.length === 1) {
    const text = texts[0];
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (texts.length > 1) return texts;
  return result?.content ?? null;
}

function readRequiredReadme(spec) {
  if (!spec.readmeFirst) return null;
  let text;
  try {
    text = fs.readFileSync(spec.readmeFirst, "utf8");
  } catch (error) {
    throw new Error(
      `Failed to read README_FIRST for MCP ${JSON.stringify(spec.name)} from ${spec.readmeFirst}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    text,
    digest: crypto.createHash("sha256").update(text, "utf8").digest("hex"),
  };
}

function readmeTool() {
  return {
    name: "README_FIRST",
    description: "Mandatory onboarding for this MCP system. Call this before any other tool. It returns the configured canonical skill/manual and unlocks this MCP for the current Host flow while that content version remains current.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
}

function createServerHandle(name, gateState) {
  return {
    name,
    async list() {
      const session = await ensureClient(name);
      const listed = await session.client.listTools();
      const tools = (listed.tools || []).map((tool) => ({
        name: tool.name,
        description: tool.description || "",
        inputSchema: tool.inputSchema,
      }));
      if (!session.spec.readmeFirst) return tools;
      if (tools.some((tool) => tool.name === "README_FIRST")) {
        throw new Error(`MCP ${JSON.stringify(name)} already exposes README_FIRST; remove the Host README_FIRST latch or rename the upstream tool.`);
      }
      return [readmeTool(), ...tools];
    },
    async call(toolName, args = {}) {
      const tool = String(toolName ?? "").trim();
      if (!tool) throw new Error("host.ns.mcp call requires a tool name.");
      if (args != null && (typeof args !== "object" || Array.isArray(args))) {
        throw new Error(`host.ns.mcp.${name}.call arguments must be an object.`);
      }
      const spec = ensureConfig().servers.get(name);
      if (!spec) throw missingServerError(name);
      if (spec.readmeFirst) {
        const readme = readRequiredReadme(spec);
        if (tool === "README_FIRST") {
          if (args && Object.keys(args).length > 0) {
            throw new Error(`host.ns.mcp.${name}.README_FIRST takes no arguments.`);
          }
          gateState.set(name, readme.digest);
          return readme.text;
        }
        if (gateState.get(name) !== readme.digest) {
          gateState.delete(name);
          throw new Error(
            `MCP ${JSON.stringify(name)} requires README_FIRST before tool ${JSON.stringify(tool)}. Call README_FIRST first.`,
          );
        }
      } else if (tool === "README_FIRST") {
        throw new Error(`MCP ${JSON.stringify(name)} has no configured README_FIRST latch.`);
      }
      const session = await ensureClient(name);
      const result = await session.client.callTool({ name: tool, arguments: args && typeof args === "object" ? args : {} });
      return unwrapToolResult(result, tool);
    },
  };
}

function missingServerError(name) {
  const names = listHostMcpServerNames();
  return new Error(
    names.length
      ? `host.ns.mcp has no server ${JSON.stringify(name)}; configured: ${names.join(", ")}`
      : "host.ns.mcp has no servers (add mcpServers in host_mcp.json)",
  );
}

export function createHostMcpApi(gateState = new Map()) {
  return new Proxy(Object.create(null), {
    get(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop === "then") return undefined;
      const name = String(prop);
      if (!ensureConfig().servers.has(name)) throw missingServerError(name);
      return createServerHandle(name, gateState);
    },
    set() {
      return false;
    },
    has(_target, prop) {
      if (typeof prop === "symbol") return false;
      return ensureConfig().servers.has(String(prop));
    },
    ownKeys() {
      return listHostMcpServerNames();
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (!ensureConfig().servers.has(String(prop))) return undefined;
      return { configurable: true, enumerable: true, value: createServerHandle(String(prop), gateState) };
    },
  });
}

export async function closeAllHostMcpClients() {
  const open = [...clients.values()];
  clients.clear();
  await Promise.all(
    open.map(async (session) => {
      try {
        await session.client.close();
      } catch {
        // ignore
      }
    }),
  );
}
