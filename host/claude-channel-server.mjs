#!/usr/bin/env node
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  claudeChannelIdForSession,
  DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR,
  hasClaudeChannelPairingSent,
  markClaudeChannelPairingSent,
  newClaudeChannelId,
  removeClaudeChannelRegistration,
  writeClaudeChannelRegistration,
} from "./claude-channel-registry.mjs";

const WAKE_CONTENT = "@host Mail Received.";

function channelPairContent(channelId) {
  return `@host Pair Claude active receiver. Channel id: ${channelId}. Ensure the current conversation has a Host flow (call README_FIRST once if needed), then load the Host elevated capability \"claude\" and call claude.self({channelId:${JSON.stringify(channelId)}}).`;
}

function channelInstructions(channelId) {
  return `This local MCP server is the active-mail wake channel paired with Host. Its channel id is ${channelId}. On the pairing event, bind the current Host flow with the Host elevated \"claude\" capability. A later '${WAKE_CONTENT}' event is only a wake signal; call Host with the same flow id and read the actual queued message from the ordinary mail[] result.`;
}

async function readJson(req, maxBytes = 16_384) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error(`Claude channel wake request exceeds ${maxBytes} bytes.`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

function sendJson(res, status, value) {
  const body = `${JSON.stringify(value)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export async function startClaudeChannelWakeServer({
  channelId = newClaudeChannelId(),
  registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR,
  notify,
  host = "127.0.0.1",
  port = 0,
} = {}) {
  if (typeof notify !== "function") throw new TypeError("Claude channel wake server requires notify(notification).");
  let closed = false;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${host}`);
      if (req.method === "GET" && url.pathname === "/v1/health") {
        sendJson(res, 200, { ok: true, channelId, pid: process.pid });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/wake") {
        const body = await readJson(req);
        const flowId = body?.flowId == null ? null : String(body.flowId);
        await notify({
          method: "notifications/claude/channel",
          params: { content: WAKE_CONTENT, meta: flowId ? { flow_id: flowId } : {} },
        });
        sendJson(res, 202, { accepted: true, channelId });
        return;
      }
      sendJson(res, 404, { error: "Not Found" });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Claude channel wake server did not receive a TCP address.");
  }
  const registration = writeClaudeChannelRegistration(
    { channelId, pid: process.pid, host, port: address.port, startedAt: Date.now() },
    { registryDir },
  );
  const cleanupRegistrySync = () => {
    try { removeClaudeChannelRegistration(channelId, { registryDir, expectedPid: process.pid }); } catch {}
  };
  process.once("exit", cleanupRegistrySync);
  return Object.freeze({
    ...registration,
    async close() {
      if (closed) return;
      closed = true;
      process.off("exit", cleanupRegistrySync);
      await new Promise((resolve) => server.close(() => resolve()));
      cleanupRegistrySync();
    },
  });
}

export function createClaudeChannelMcpServer({ channelId = newClaudeChannelId() } = {}) {
  const server = new McpServer(
    { name: "host-mail-channel", version: "0.1.0" },
    {
      capabilities: { experimental: { "claude/channel": {} } },
      instructions: channelInstructions(channelId),
    },
  );
  return Object.freeze({ server, channelId });
}

export async function startClaudeChannelStdio({
  registryDir = DEFAULT_CLAUDE_CHANNEL_REGISTRY_DIR,
  sessionId = process.env.CLAUDE_CODE_SESSION_ID || null,
} = {}) {
  const channelId = sessionId ? claudeChannelIdForSession(sessionId) : newClaudeChannelId();
  const { server } = createClaudeChannelMcpServer({ channelId });
  const transport = new StdioServerTransport();
  let wakeServer = null;
  let shuttingDown = false;
  server.server.oninitialized = () => {
    if (sessionId && hasClaudeChannelPairingSent(sessionId, { registryDir })) return;
    void server.server.notification({
      method: "notifications/claude/channel",
      params: { content: channelPairContent(channelId), meta: { channel_id: channelId } },
    }).then(() => {
      if (sessionId) markClaudeChannelPairingSent(sessionId, { registryDir });
    }).catch((error) => {
      process.stderr.write(`[claude-channel] pairing notification failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  };
  wakeServer = await startClaudeChannelWakeServer({
    channelId,
    registryDir,
    notify: (notification) => server.server.notification(notification),
  });
  await server.connect(transport);

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await wakeServer?.close().catch(() => {});
    await server.close().catch(() => {});
  };
  process.stdin.once("end", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  return Object.freeze({ channelId, wakeServer, server, shutdown });
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) await startClaudeChannelStdio();
