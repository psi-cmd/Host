import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { attachConnectedProfile, detachConnectedProfile } from "./runtime.mjs";
import {
  renderHostLinkCmdScript,
  renderHostLinkPowerShellScript,
  renderHostLinkShellScript,
} from "./link-bootstrap.mjs";
import { createHostLinkProfileAdapter, normalizeHostLinkShell } from "./link-profile.mjs";
import { acceptWebSocketUpgrade, isWebSocketUpgrade } from "./websocket-stream.mjs";

export const HOST_LINK_PROTOCOL_VERSION = 1;
export const HOST_LINK_PUBLIC_PREFIX = "/host-link";
export const HOST_LINK_CONNECT_PATH = `${HOST_LINK_PUBLIC_PREFIX}/connect`;
export const HOST_LINK_INTERNAL_OPEN_PATH = "/__host-link/open";
export const HOST_LINK_NATIVE_TARGETS = Object.freeze(["darwin-arm64", "darwin-x86_64"]);

const PROFILE_RE = /^[a-z][a-z0-9-]*$/;

function newConnectionId() {
  return `hl${crypto.randomBytes(8).toString("hex")}`;
}

function writeHttpError(socket, status, message, extraHeaders = {}) {
  if (socket.destroyed) return;
  const body = `${message}\n`;
  const headers = Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}\r\n`).join("");
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\n${headers}Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

function writeUpgradeAccepted(socket) {
  socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: hostlink\r\n\r\n");
}

function readHandshakeLine(socket, initial = Buffer.alloc(0), maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.from(initial || Buffer.alloc(0));
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const finishIfReady = () => {
      if (buffer.length > maxBytes) {
        cleanup();
        reject(new Error("HostLink handshake exceeds 4096 bytes"));
        return true;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) return false;
      cleanup();
      socket.pause();
      resolve({
        line: buffer.subarray(0, newline).toString("utf8").replace(/\r$/, ""),
        rest: buffer.subarray(newline + 1),
      });
      return true;
    };
    const onError = (error) => { cleanup(); reject(error); };
    const onClose = () => { cleanup(); reject(new Error("HostLink peer closed before handshake")); };
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      finishIfReady();
    };
    if (finishIfReady()) return;
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.resume();
  });
}

function parseConnectHandshake(line) {
  const parts = String(line).trim().split(/\s+/);
  if (parts[0] !== "HOSTLINK/1" || parts[1] !== "CONNECT") {
    throw new Error("expected HOSTLINK/1 CONNECT <profile> <shell>");
  }
  const name = String(parts[2] || "").toLowerCase();
  if (!PROFILE_RE.test(name)) throw new Error("HostLink profile name must be lowercase letters, digits, and hyphens");
  return { name, shell: normalizeHostLinkShell(parts[3]) };
}

function publicRequestUrl(req, pathname, fallbackPort) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const protocol = forwardedProto || (req.socket?.encrypted ? "https" : "http");
  const authority = forwardedHost || req.headers.host || `127.0.0.1:${fallbackPort}`;
  return new URL(pathname, `${protocol}://${authority}`).href;
}

function sendText(res, body, { filename = "", status = 200, headers = {} } = {}) {
  res.statusCode = status;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  if (filename) res.setHeader("content-disposition", `attachment; filename=\"${filename}\"`);
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.end(body);
}

async function loadNativeHelpers(nativeDir) {
  const baseUrl = nativeDir instanceof URL
    ? new URL(nativeDir.href.endsWith("/") ? nativeDir.href : `${nativeDir.href}/`)
    : pathToFileURL(`${path.resolve(String(nativeDir))}${path.sep}`);
  const helpers = new Map();
  for (const target of HOST_LINK_NATIVE_TARGETS) {
    try {
      const bytes = await fsp.readFile(new URL(target, baseUrl));
      helpers.set(target, {
        target,
        bytes,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return helpers;
}

export async function startHostLinkServer({
  host = "127.0.0.1",
  port = Number(process.env.HOST_LINK_HTTP_PORT ?? 0),
  nativeDir = process.env.HOST_LINK_NATIVE_DIR || new URL("./native-bin/", import.meta.url),
} = {}) {
  const nativeHelpers = await loadNativeHelpers(nativeDir);
  const endpoints = new Map();
  let closed = false;
  let boundPort = 0;

  const removeEndpoint = (endpoint) => {
    if (endpoints.get(endpoint.name) !== endpoint) return;
    endpoints.delete(endpoint.name);
    detachConnectedProfile(endpoint.name, endpoint.connectionId);
    if (endpoint.proxy && !endpoint.proxy.destroyed) endpoint.proxy.destroy();
    if (!endpoint.socket.destroyed) endpoint.socket.destroy();
  };

  const releaseProxy = (endpoint, proxy) => {
    if (endpoint.proxy !== proxy) return;
    endpoint.proxy = null;
    endpoint.busy = false;
    endpoint.socket.off("data", endpoint.onIdleData);
    endpoint.socket.on("data", endpoint.onIdleData);
    endpoint.socket.resume();
  };

  const acceptRemote = ({ name, shell }, socket, rest) => {
    const previous = endpoints.get(name);
    if (previous) {
      endpoints.delete(name);
      detachConnectedProfile(name, previous.connectionId);
      previous.proxy?.destroy();
      previous.socket.destroy();
    }

    const endpoint = {
      name,
      shell,
      connectionId: newConnectionId(),
      socket,
      pending: rest,
      proxy: null,
      busy: false,
      connectedAt: Date.now(),
      onIdleData: null,
    };
    endpoint.onIdleData = (chunk) => {
      endpoint.pending = endpoint.pending.length ? Buffer.concat([endpoint.pending, chunk]) : Buffer.from(chunk);
    };
    const adapter = createHostLinkProfileAdapter({ name, shell, host, port: boundPort });
    attachConnectedProfile(name, adapter, {
      connectionId: endpoint.connectionId,
      shell,
      description: `connected HostLink ${shell} profile`,
    });
    endpoints.set(name, endpoint);
    socket.on("data", endpoint.onIdleData);
    socket.resume();
    socket.once("end", () => removeEndpoint(endpoint));
    socket.once("close", () => removeEndpoint(endpoint));
    socket.once("error", () => removeEndpoint(endpoint));
  };

  const acceptProxy = (endpoint, proxy, rest = Buffer.alloc(0)) => {
    endpoint.busy = true;
    endpoint.proxy = proxy;
    endpoint.socket.off("data", endpoint.onIdleData);
    proxy.write(`HOSTLINK/1 READY ${endpoint.shell}\n`);

    const onRemoteData = (chunk) => {
      if (!proxy.destroyed) proxy.write(chunk);
    };
    const onProxyData = (chunk) => {
      if (!endpoint.socket.destroyed) endpoint.socket.write(chunk);
    };
    const cleanup = () => {
      endpoint.socket.off("data", onRemoteData);
      proxy.off("data", onProxyData);
      releaseProxy(endpoint, proxy);
    };

    endpoint.socket.on("data", onRemoteData);
    proxy.on("data", onProxyData);
    proxy.once("end", () => {
      cleanup();
      if (!proxy.destroyed) proxy.destroy();
    });
    proxy.once("close", cleanup);
    proxy.once("error", cleanup);

    if (endpoint.pending?.length) {
      proxy.write(endpoint.pending);
      endpoint.pending = Buffer.alloc(0);
    }
    if (rest.length) endpoint.socket.write(rest);
    endpoint.socket.resume();
    proxy.resume();
  };

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      sendText(res, "Bad Request\n", { status: 400 });
      return;
    }
    if (req.method !== "GET") {
      sendText(res, "Method Not Allowed\n", { status: 405, headers: { allow: "GET" } });
      return;
    }
    if (pathname === `${HOST_LINK_PUBLIC_PREFIX}/connect.sh`) {
      const helpers = [...nativeHelpers.values()].map((helper) => ({
        target: helper.target,
        sha256: helper.sha256,
        url: publicRequestUrl(req, `${HOST_LINK_PUBLIC_PREFIX}/bin/${helper.target}`, boundPort),
      }));
      sendText(res, renderHostLinkShellScript({
        url: publicRequestUrl(req, HOST_LINK_CONNECT_PATH, boundPort),
        nativeHelpers: helpers,
      }), { filename: "connect.sh" });
      return;
    }
    if (pathname === `${HOST_LINK_PUBLIC_PREFIX}/connect.ps1`) {
      sendText(res, renderHostLinkPowerShellScript({ url: publicRequestUrl(req, HOST_LINK_CONNECT_PATH, boundPort) }), { filename: "connect.ps1" });
      return;
    }
    if (pathname === `${HOST_LINK_PUBLIC_PREFIX}/connect.cmd`) {
      sendText(res, renderHostLinkCmdScript({ powershellUrl: publicRequestUrl(req, `${HOST_LINK_PUBLIC_PREFIX}/connect.ps1`, boundPort) }), { filename: "connect.cmd" });
      return;
    }
    if (pathname === HOST_LINK_CONNECT_PATH) {
      sendText(res, "HostLink requires WebSocket Upgrade\n", { status: 426, headers: { upgrade: "websocket" } });
      return;
    }
    if (pathname.startsWith(`${HOST_LINK_PUBLIC_PREFIX}/bin/`)) {
      const target = pathname.slice(`${HOST_LINK_PUBLIC_PREFIX}/bin/`.length);
      const helper = nativeHelpers.get(target);
      if (!helper) {
        sendText(res, "HostLink native helper not found\n", { status: 404 });
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-length", String(helper.bytes.length));
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-hostlink-sha256", helper.sha256);
      res.end(helper.bytes);
      return;
    }
    sendText(res, "Not Found\n", { status: 404 });
  });

  server.on("upgrade", async (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      writeHttpError(socket, "400 Bad Request", "Bad Request");
      return;
    }

    if (url.pathname === HOST_LINK_CONNECT_PATH) {
      if (!isWebSocketUpgrade(req)) {
        writeHttpError(socket, "426 Upgrade Required", "HostLink requires a WebSocket Upgrade", { Upgrade: "websocket" });
        return;
      }
      let stream;
      try {
        stream = acceptWebSocketUpgrade(req, socket, head);
        const { line, rest } = await readHandshakeLine(stream);
        acceptRemote(parseConnectHandshake(line), stream, rest);
      } catch {
        if (stream) stream.destroy();
        else socket.destroy();
      }
      return;
    }

    if (url.pathname === HOST_LINK_INTERNAL_OPEN_PATH) {
      const upgrade = String(req.headers.upgrade || "").trim().toLowerCase();
      const connection = String(req.headers.connection || "").toLowerCase();
      if (upgrade !== "hostlink" || !connection.split(",").some((part) => part.trim() === "upgrade")) {
        writeHttpError(socket, "426 Upgrade Required", "internal HostLink requires Upgrade: hostlink", { Upgrade: "hostlink" });
        return;
      }
      const name = String(url.searchParams.get("profile") || "").trim().toLowerCase();
      if (!PROFILE_RE.test(name)) {
        writeHttpError(socket, "400 Bad Request", "invalid HostLink profile name");
        return;
      }
      const endpoint = endpoints.get(name);
      if (!endpoint || endpoint.socket.destroyed) {
        writeHttpError(socket, "404 Not Found", "HostLink profile not connected");
        return;
      }
      if (endpoint.busy) {
        writeHttpError(socket, "409 Conflict", "HostLink profile busy");
        return;
      }
      writeUpgradeAccepted(socket);
      acceptProxy(endpoint, socket, head);
      return;
    }

    writeHttpError(socket, "404 Not Found", "Not Found");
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
    throw new Error("HostLink server did not receive a TCP address");
  }
  boundPort = address.port;

  return Object.freeze({
    pid: process.pid,
    host,
    port: boundPort,
    protocol: "http-upgrade",
    list() {
      return [...endpoints.values()].map(({ name, shell, connectedAt, busy }) => ({ name, shell, connectedAt, busy }));
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const endpoint of endpoints.values()) {
        detachConnectedProfile(endpoint.name, endpoint.connectionId);
        endpoint.proxy?.destroy();
        endpoint.socket.destroy();
      }
      endpoints.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  });
}
