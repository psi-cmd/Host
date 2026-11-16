import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createHostAttachSession } from "./attach-session.mjs";
import { allocateFlowId, hasHostFlow } from "./runtime.mjs";

export const HOST_ATTACH_PROTOCOL_VERSION = 1;
export const DEFAULT_HOST_ATTACH_REGISTRY_DIR =
  process.env.HOST_ATTACH_REGISTRY_DIR ||
  fileURLToPath(new URL("../.cache/host-attach/", import.meta.url));

function sendJson(res, status, value) {
  const body = `${JSON.stringify(value)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function errorJson(error) {
  return {
    error: error instanceof Error ? error.message : String(error),
    name: error instanceof Error ? error.name : "Error",
    ...(Array.isArray(error?.hostAttachLogs) && error.hostAttachLogs.length
      ? { logs: error.hostAttachLogs }
      : {}),
  };
}

async function readJson(req, maxBytes = 1_000_000) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error(`Host attach request exceeds ${maxBytes} bytes.`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

function newSessionId() {
  return `ha${crypto.randomBytes(8).toString("hex")}`;
}

function sessionRoute(pathname) {
  const match = /^\/v1\/host-attach\/session\/([^/]+)(?:\/(eval|complete))?$/.exec(pathname);
  if (!match) return null;
  return { sessionId: decodeURIComponent(match[1]), action: match[2] || "session" };
}

export async function startHostAttachServer({
  registryDir = DEFAULT_HOST_ATTACH_REGISTRY_DIR,
  host = "127.0.0.1",
  port = 0,
} = {}) {
  const sessions = new Map();
  let registryFile = "";
  let closed = false;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${host}`);

      if (req.method === "GET" && url.pathname === "/v1/host-attach/health") {
        sendJson(res, 200, { ok: true, pid: process.pid, protocol: HOST_ATTACH_PROTOCOL_VERSION });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/host-attach/probe") {
        const flowId = url.searchParams.get("flowId") || "";
        sendJson(res, 200, {
          pid: process.pid,
          protocol: HOST_ATTACH_PROTOCOL_VERSION,
          canCreateFlow: true,
          flowId,
          present: hasHostFlow(flowId),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/host-attach/session") {
        const body = await readJson(req);
        const createdFlow = body.flowId === undefined;
        const flowId = createdFlow ? allocateFlowId() : String(body.flowId || "").trim();
        if (!createdFlow && !hasHostFlow(flowId)) {
          sendJson(res, 404, { error: `Flow ${JSON.stringify(flowId)} is not live in this Host runtime.` });
          return;
        }
        const sessionId = newSessionId();
        sessions.set(sessionId, createHostAttachSession(flowId));
        sendJson(res, 201, { sessionId, flowId, createdFlow, pid: process.pid, protocol: HOST_ATTACH_PROTOCOL_VERSION });
        return;
      }

      const route = sessionRoute(url.pathname);
      if (route) {
        const session = sessions.get(route.sessionId);
        if (!session) {
          sendJson(res, 404, { error: "Host attach session not found." });
          return;
        }

        if (req.method === "POST" && route.action === "eval") {
          const body = await readJson(req);
          const result = await session.eval(body.code);
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "POST" && route.action === "complete") {
          const body = await readJson(req);
          const result = await session.complete(body.line);
          sendJson(res, 200, result);
          return;
        }

        if (req.method === "DELETE" && route.action === "session") {
          sessions.delete(route.sessionId);
          await session.close();
          sendJson(res, 200, { sessionId: route.sessionId, closed: true });
          return;
        }
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (error) {
      sendJson(res, 400, errorJson(error));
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
    throw new Error("Host attach server did not receive a TCP address.");
  }

  await fsp.mkdir(registryDir, { recursive: true });
  registryFile = `${registryDir.replace(/[\\/]$/, "")}/${process.pid}.json`;
  await fsp.writeFile(
    registryFile,
    `${JSON.stringify({
      protocol: HOST_ATTACH_PROTOCOL_VERSION,
      pid: process.pid,
      host,
      port: address.port,
      startedAt: Date.now(),
    })}\n`,
    "utf8",
  );

  const cleanupRegistrySync = () => {
    if (!registryFile) return;
    try {
      fs.unlinkSync(registryFile);
    } catch {
      // stale registry entries are also pruned by the client
    }
  };
  process.once("exit", cleanupRegistrySync);

  return Object.freeze({
    pid: process.pid,
    host,
    port: address.port,
    registryFile,
    async close() {
      if (closed) return;
      closed = true;
      process.off("exit", cleanupRegistrySync);
      await Promise.all([...sessions.values()].map((session) => session.close().catch(() => {})));
      sessions.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      await fsp.unlink(registryFile).catch(() => {});
    },
  });
}
