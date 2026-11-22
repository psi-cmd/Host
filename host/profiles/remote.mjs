import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HostError } from "../errors.mjs";

export const HOST_REMOTE_FILE = process.env.HOST_REMOTE_FILE || fileURLToPath(new URL("../../.cache/host-remote/hosts.json", import.meta.url));
const NAME_RE = /^[a-z][a-z0-9-]*$/;
const connections = new Map();
const remoteFlows = new Map();

export function readRemoteHosts(file = HOST_REMOTE_FILE) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    const profiles = value?.profiles ?? {};
    if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) throw new Error("invalid profiles object");
    return profiles;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`Cannot load remote Host profiles from ${file}: ${error.message}`, { cause: error });
  }
}

export function saveRemoteHost(name, { url, token }, file = HOST_REMOTE_FILE) {
  if (!NAME_RE.test(name)) throw new Error("Remote Host profile names must contain lowercase letters, digits and hyphens, starting with a letter");
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol)) throw new Error("Remote Host MCP URL must be HTTP or HTTPS");
  if (!String(token || "").trim()) throw new Error("Remote Host access token is required");
  const profiles = readRemoteHosts(file);
  profiles[name] = { url: target.href, token: String(token) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ profiles }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return { on: name, url: target.href };
}

export function removeRemoteHost(name, file = HOST_REMOTE_FILE) {
  const profiles = readRemoteHosts(file);
  if (!Object.hasOwn(profiles, name)) return false;
  delete profiles[name];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ profiles }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return true;
}

function remoteInfo(on, spec) {
  return {
    on, dynamic: false, kind: "remote-host",
    description: `remote Host at ${spec.url}`,
    capabilities: ["readme", "host_apply"],
  };
}

export function listRemoteHostProfiles() {
  return Object.entries(readRemoteHosts()).map(([on, spec]) => remoteInfo(on, spec));
}

function parseToolPayload(result, tool) {
  const blocks = result?.content?.filter((item) => item?.type === "text") ?? [];
  if (!blocks.length) throw new HostError("HOST_REMOTE_RESPONSE", `${tool}: missing MCP text response`);
  const raw = blocks.map((item) => item.text).join("\n");
  if (tool === "README_FIRST") return raw;
  try { return JSON.parse(raw); }
  catch (cause) { throw new HostError("HOST_REMOTE_RESPONSE", `${tool}: invalid Host JSON`, { cause }); }
}

function remoteError(on, payload) {
  const error = new HostError(String(payload.code || "HOST_REMOTE_ERROR"), String(payload.error || "Remote Host apply failed"));
  error.remoteProfile = on;
  error.remoteFlowId = payload.id ?? null;
  error.remoteTraceback = typeof payload.traceback === "string" ? payload.traceback : "";
  return error;
}

async function connectRemote(on, spec) {
  const signature = `${spec.url}\n${spec.token}`;
  const cached = connections.get(on);
  if (cached?.signature === signature) return cached.ready;
  if (cached) { connections.delete(on); await cached.ready?.then((entry) => entry.client.close(), () => {}); }
  const entry = { signature, ready: null };
  const ready = (async () => {
    const client = new Client({ name: "host-remote", version: "0.1.0" }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(spec.url), {
      requestInit: { headers: { Authorization: `Bearer ${spec.token}` } },
    });
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      const applyTool = tools.includes("host_apply") ? "host_apply" : tools.includes("host_eval") ? "host_eval" : null;
      if (!tools.includes("README_FIRST") || !applyTool) throw new Error("MCP endpoint does not expose README_FIRST and host_apply/host_eval");
      return { client, applyTool };
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  })();
  entry.ready = ready;
  connections.set(on, entry);
  ready.catch(() => { if (connections.get(on) === entry) connections.delete(on); });
  return ready;
}

async function invokeRemoteTool(on, entry, args) {
  try { return await entry.client.callTool(args); }
  catch (error) {
    const cached = connections.get(on);
    if (cached) connections.delete(on);
    for (const key of remoteFlows.keys()) if (key.startsWith(`${on}\u0000`)) remoteFlows.delete(key);
    await entry.client.close().catch(() => {});
    throw error;
  }
}

function remoteFlowKey(on, localFlow) { return `${on}\u0000${localFlow}`; }
function extractFlowId(text) {
  const match = text.match(/Host flow id:\s*([a-zA-Z0-9_-]+)/);
  if (!match) throw new HostError("HOST_REMOTE_RESPONSE", "Remote README_FIRST did not provide a Host flow id");
  return match[1];
}

export async function callRemoteHost(on, localFlow, operation, source = "", { onMedia } = {}) {
  const spec = readRemoteHosts()[on];
  if (!spec) throw new HostError("HOST_REMOTE_UNKNOWN", `Unknown remote Host profile ${JSON.stringify(on)}`);
  const entry = await connectRemote(on, spec);
  const { applyTool } = entry;
  const key = remoteFlowKey(on, localFlow);
  let id = remoteFlows.get(key);
  if (!id || operation === "readme") {
    const result = await invokeRemoteTool(on, entry, { name: "README_FIRST", arguments: { ...(id ? { id } : {}), ...(operation === "readme" && source.trim() ? { task: source } : {}) } });
    if (result.isError) throw remoteError(on, { error: parseToolPayload(result, "README_FIRST") });
    const readme = parseToolPayload(result, "README_FIRST");
    id = extractFlowId(readme);
    remoteFlows.set(key, id);
    if (operation === "readme") return readme;
  }
  if (operation !== "host_apply") throw new HostError("HOST_REMOTE_OPERATION", `Unknown remote Host operation ${operation}`);
  const args = applyTool === "host_eval" ? { code: source, id } : { edit: source, id };
  const result = await invokeRemoteTool(on, entry, { name: applyTool, arguments: args });
  const payload = parseToolPayload(result, applyTool);
  if (result.isError) throw remoteError(on, payload);
  if (payload.id && payload.id !== id) remoteFlows.set(key, payload.id);
  if (onMedia) {
    for (const block of result.content ?? []) {
      if ((block.type === "image" || block.type === "audio") && block.data) {
        await onMedia(block.type, Buffer.from(block.data, "base64"));
      }
    }
  }
  return payload;
}

export function remoteHostProfileDriver(on) {
  const spec = readRemoteHosts()[on];
  if (!spec) return null;
  const info = remoteInfo(on, spec);
  return Object.freeze({
    on, info, capabilities: new Set(info.capabilities),
    bind(bag) {
      const unknown = Object.keys(bag ?? {}).filter((key) => key !== "on");
      if (unknown.length) throw new Error(`remote Host ${on} does not support options: ${unknown.join(", ")}`);
      return { on };
    },
    readme(flowId, task) { return callRemoteHost(on, flowId, "readme", task); },
    hostApply(flowId, source, options) { return callRemoteHost(on, flowId, "host_apply", source, options); },
  });
}

export function forgetRemoteHostFlow(flowId) {
  for (const key of remoteFlows.keys()) if (key.endsWith(`\u0000${flowId}`)) remoteFlows.delete(key);
}

export async function closeRemoteHostConnections() {
  const live = [...connections.values()];
  connections.clear();
  remoteFlows.clear();
  await Promise.all(live.map(async (item) => {
    const entry = await item.ready.catch(() => null);
    await entry?.client.close().catch(() => {});
  }));
}
