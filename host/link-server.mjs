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
import { renderHostLinkJavaScriptExecBootstrap } from "./link-exec-bootstrap.mjs";
import { renderHostLinkPythonExecBootstrap } from "./link-exec-python-bootstrap.mjs";
import { renderHostLinkWolframExecBootstrap } from "./link-exec-wolfram-bootstrap.mjs";
import { resolvePublicOrigin } from "../public-origin.mjs";
import { createHostLinkProfileAdapter, normalizeHostLinkShell } from "./link-profile.mjs";
import { createHostLinkMessageDecoder, decodeHostLinkBytes, encodeHostLinkBytes, encodeHostLinkMessage } from "./link-message.mjs";
import { acceptWebSocketUpgrade, isWebSocketUpgrade } from "./websocket-stream.mjs";

export const HOST_LINK_PROTOCOL_VERSION = 1;
export const HOST_LINK_PUBLIC_PREFIX = "/host-link";
export const HOST_LINK_CONNECT_PATH = `${HOST_LINK_PUBLIC_PREFIX}/connect`;
export const HOST_LINK_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.js`;
export const HOST_LINK_PYTHON_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.py`;
export const HOST_LINK_WOLFRAM_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.wl`;
export const HOST_LINK_HTTP_EXEC_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec-http`;
export const HOST_LINK_INTERNAL_OPEN_PATH = "/__host-link/open";
export const HOST_LINK_NATIVE_TARGETS = Object.freeze(["darwin-arm64", "darwin-x86_64"]);
export const HOST_LINK_NATIVE_PROTOCOL_VERSION = 3;
const HOST_LINK_FILE_CHUNK_BYTES = 64 * 1024;

const PROFILE_RE = /^[a-z][a-z0-9-]*$/;
const LANGUAGE_RE = /^[a-z][a-z0-9+_.-]*$/;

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

function parseRemoteHandshake(line) {
  const parts = String(line).trim().split(/\s+/);
  if (parts[0] !== "HOSTLINK/1") throw new Error("expected HOSTLINK/1 handshake");
  const name = String(parts[2] || "").toLowerCase();
  if (!PROFILE_RE.test(name)) throw new Error("HostLink profile name must be lowercase letters, digits, and hyphens");
  if (parts[1] === "CONNECT") return { kind: "legacy-shell", name, shell: normalizeHostLinkShell(parts[3]) };
  if (parts[1] === "SHELL") {
    const features = parts.slice(4).map((value) => String(value).trim().toLowerCase()).filter(Boolean);
    return { kind: "shell", name, shell: normalizeHostLinkShell(parts[3]), features };
  }
  if (parts[1] === "EXEC") {
    const language = String(parts[3] || "").trim().toLowerCase();
    if (!LANGUAGE_RE.test(language)) throw new Error("HostLink execution language is invalid");
    return { kind: "execution", name, language };
  }
  throw new Error("expected HOSTLINK/1 SHELL|CONNECT <profile> <shell> or HOSTLINK/1 EXEC <profile> <language>");
}

function publicRequestUrl(req, pathname, fallbackPort) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const configuredOrigin = resolvePublicOrigin();
  const protocol = forwardedProto || configuredOrigin?.protocol.replace(/:$/, "") || (req.socket?.encrypted ? "https" : "http");
  const authority = forwardedHost || configuredOrigin?.host || req.headers.host || `127.0.0.1:${fallbackPort}`;
  return new URL(pathname, `${protocol}://${authority}`).href;
}

function sendText(res, body, { filename = "", status = 200, headers = {} } = {}) {
  res.statusCode = status;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  if (filename) res.setHeader("content-disposition", `attachment; filename=\"${filename}\"`);
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.end(body);
}

function sendJson(res, value, { status = 200, headers = {} } = {}) {
  const body = `${JSON.stringify(value)}\n`;
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  for (const [name, headerValue] of Object.entries(headers)) res.setHeader(name, headerValue);
  res.end(body);
}

function readJsonRequest(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(Object.assign(new Error("HostLink HTTP execution request is too large"), { code: "ERR_HOST_LINK_BODY_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.once("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.once("error", reject);
  });
}

async function loadNativeHelpers(nativeDir) {
  const baseUrl = nativeDir instanceof URL
    ? new URL(nativeDir.href.endsWith("/") ? nativeDir.href : `${nativeDir.href}/`)
    : pathToFileURL(`${path.resolve(String(nativeDir))}${path.sep}`);
  const helpers = new Map();
  for (const target of HOST_LINK_NATIVE_TARGETS) {
    try {
      const artifact = `${target}.v${HOST_LINK_NATIVE_PROTOCOL_VERSION}`;
      const bytes = await fsp.readFile(new URL(artifact, baseUrl));
      helpers.set(target, {
        target,
        artifact,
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
  const httpSessions = new Map();
  let closed = false;
  let boundPort = 0;

  const removeEndpoint = (endpoint) => {
    if (endpoints.get(endpoint.name) !== endpoint) return;
    endpoints.delete(endpoint.name);
    if (endpoint.sessionId) httpSessions.delete(endpoint.sessionId);
    detachConnectedProfile(endpoint.name, endpoint.connectionId);
    endpoint.rejectPending?.(new Error(`HostLink profile ${endpoint.name} disconnected`));
    for (const stream of endpoint.streams?.values?.() || []) stream.proxy?.destroy();
    endpoint.streams?.clear?.();
    if (endpoint.proxy && !endpoint.proxy.destroyed) endpoint.proxy.destroy();
    endpoint.closeTransport?.();
    if (endpoint.socket && !endpoint.socket.destroyed) endpoint.socket.destroy();
  };

  const replaceEndpoint = (name, { shellFeatures = null } = {}) => {
    const previous = endpoints.get(name);
    if (!previous) return true;
    if (
      shellFeatures !== null &&
      previous.transport === "message" &&
      previous.features?.includes("single-owner-v1") &&
      !shellFeatures.includes("single-owner-v1")
    ) {
      return false;
    }
    endpoints.delete(name);
    if (previous.sessionId) httpSessions.delete(previous.sessionId);
    detachConnectedProfile(name, previous.connectionId);
    previous.rejectPending?.(new Error(`HostLink profile ${name} was replaced by a newer connection`));
    for (const stream of previous.streams?.values?.() || []) stream.proxy?.destroy();
    previous.streams?.clear?.();
    previous.proxy?.destroy();
    previous.closeTransport?.();
    if (previous.transport === "message" && previous.socket && !previous.socket.destroyed) {
      try {
        previous.socket.end(encodeHostLinkMessage({ type: "control.replaced", profile: name }));
      } catch {
        previous.socket.destroy();
      }
    } else {
      previous.socket?.destroy?.();
    }
    return true;
  };

  const releaseProxy = (endpoint, proxy) => {
    if (endpoint.proxy !== proxy) return;
    endpoint.proxy = null;
    endpoint.busy = false;
    endpoint.socket.off("data", endpoint.onIdleData);
    endpoint.socket.on("data", endpoint.onIdleData);
    endpoint.socket.resume();
  };

  const acceptLegacyRemote = ({ name, shell }, socket, rest) => {
    if (!replaceEndpoint(name, { shellFeatures: [] })) {
      socket.destroy();
      return;
    }

    const endpoint = {
      kind: "legacy-shell",
      transport: "legacy-stream",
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
      files: true,
      kind: "shell",
      language: shell === "pwsh" ? "powershell" : "shell",
      description: `connected HostLink ${shell} profile`,
    });
    endpoints.set(name, endpoint);
    socket.on("data", endpoint.onIdleData);
    socket.resume();
    socket.once("end", () => removeEndpoint(endpoint));
    socket.once("close", () => removeEndpoint(endpoint));
    socket.once("error", () => removeEndpoint(endpoint));
  };

  const acceptMessageShellRemote = ({ name, shell, features = [] }, socket, rest) => {
    if (!replaceEndpoint(name, { shellFeatures: features })) {
      socket.destroy();
      return;
    }
    const supportsFileRpc = features.includes("files-v1");
    const streams = new Map();
    const fileRequests = new Map();
    const endpoint = {
      kind: "shell",
      transport: "message",
      name,
      shell,
      features,
      connectionId: newConnectionId(),
      socket,
      streams,
      nextStreamId: 1,
      fileRequests,
      nextFileId: 1,
      connectedAt: Date.now(),
      send(message) {
        if (socket.destroyed) throw new Error(`HostLink profile ${name} is disconnected`);
        socket.write(encodeHostLinkMessage(message));
      },
      async sendAsync(message) {
        if (socket.destroyed) throw new Error(`HostLink profile ${name} is disconnected`);
        const payload = encodeHostLinkMessage(message);
        if (socket.write(payload)) return;
        await new Promise((resolve, reject) => {
          const cleanup = () => {
            socket.off("drain", onDrain);
            socket.off("close", onClose);
            socket.off("error", onError);
          };
          const onDrain = () => { cleanup(); resolve(); };
          const onClose = () => { cleanup(); reject(new Error(`HostLink profile ${name} disconnected during file transfer`)); };
          const onError = (error) => { cleanup(); reject(error); };
          socket.once("drain", onDrain);
          socket.once("close", onClose);
          socket.once("error", onError);
        });
      },
      rejectPending(error) {
        for (const request of fileRequests.values()) {
          clearTimeout(request.timer);
          request.reject(error);
        }
        fileRequests.clear();
      },
    };

    const openFileRequest = (kind, { missingOk = false, timeoutMs = 60_000 } = {}) => {
      const id = `f${endpoint.nextFileId++}`;
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          fileRequests.delete(id);
          reject(new Error(`HostLink file ${kind} ${id} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        fileRequests.set(id, { id, kind, missingOk, chunks: [], resolve, reject, timer });
      });
      return { id, promise };
    };

    const fileOps = Object.freeze({
      async readBytes(filePath, { missingOk = false } = {}) {
        const request = openFileRequest("read", { missingOk });
        await endpoint.sendAsync({ type: "file.read", id: request.id, path: String(filePath) });
        return request.promise;
      },
      async writeBytes(filePath, value) {
        const bytes = Buffer.from(value);
        const request = openFileRequest("write");
        await endpoint.sendAsync({ type: "file.write.open", id: request.id, path: String(filePath), size: bytes.length });
        for (let offset = 0; offset < bytes.length; offset += HOST_LINK_FILE_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + HOST_LINK_FILE_CHUNK_BYTES));
          await endpoint.sendAsync({ type: "file.write.data", id: request.id, data: encodeHostLinkBytes(chunk) });
        }
        await endpoint.sendAsync({ type: "file.write.commit", id: request.id });
        await request.promise;
      },
      async remove(filePath) {
        const request = openFileRequest("remove");
        await endpoint.sendAsync({ type: "file.remove", id: request.id, path: String(filePath) });
        await request.promise;
      },
    });

    const decoder = createHostLinkMessageDecoder((message) => {
      const id = message?.id == null ? "" : String(message.id);
      if (id && message?.type === "file.data") {
        const request = fileRequests.get(id);
        if (request?.kind === "read") request.chunks.push(decodeHostLinkBytes(message.data));
        return;
      }
      if (id && message?.type === "file.result") {
        const request = fileRequests.get(id);
        if (!request) return;
        fileRequests.delete(id);
        clearTimeout(request.timer);
        const status = Number(message.status ?? 0);
        if (status === 0) {
          request.resolve(request.kind === "read" ? Buffer.concat(request.chunks) : undefined);
        } else if (status === 44 && request.kind === "read" && request.missingOk) {
          request.resolve(null);
        } else {
          request.reject(new Error(String(message.error || `HostLink file ${request.kind} failed with status ${status}`)));
        }
        return;
      }
      const stream = id ? streams.get(id) : null;
      if (!stream) return;
      if (message.type === "stream.data") {
        const bytes = decodeHostLinkBytes(message.data);
        if (bytes.length && !stream.proxy.destroyed) stream.proxy.write(bytes);
        return;
      }
      if (message.type === "stream.exit" || message.type === "stream.error") {
        stream.remoteClosed = true;
        streams.delete(id);
        if (!stream.proxy.destroyed) stream.proxy.end();
      }
    });

    const adapter = createHostLinkProfileAdapter({ name, shell, host, port: boundPort });
    attachConnectedProfile(name, adapter, {
      connectionId: endpoint.connectionId,
      shell,
      files: true,
      ...(supportsFileRpc ? { fileOps } : {}),
      kind: "shell",
      language: shell === "pwsh" ? "powershell" : "shell",
      description: `connected HostLink ${shell} multiplexed profile`,
    });
    endpoints.set(name, endpoint);
    socket.on("data", (chunk) => {
      try { decoder.push(chunk); }
      catch { removeEndpoint(endpoint); }
    });
    socket.resume();
    if (rest?.length) {
      try { decoder.push(rest); }
      catch { removeEndpoint(endpoint); return; }
    }
    socket.once("end", () => removeEndpoint(endpoint));
    socket.once("close", () => removeEndpoint(endpoint));
    socket.once("error", () => removeEndpoint(endpoint));
  };

  const acceptExecutionRemote = ({ name, language }, socket, rest) => {
    replaceEndpoint(name);
    const pending = new Map();
    const endpoint = {
      kind: "execution",
      name,
      language,
      shell: "",
      connectionId: newConnectionId(),
      socket,
      connectedAt: Date.now(),
      busy: false,
      nextRequestId: 1,
      rejectPending(error) {
        for (const item of pending.values()) {
          clearTimeout(item.timer);
          item.reject(error);
        }
        pending.clear();
      },
    };

    const decoder = createHostLinkMessageDecoder((message) => {
      if (message?.type !== "result" || message.id == null) return;
      const key = String(message.id);
      const item = pending.get(key);
      if (!item) return;
      pending.delete(key);
      clearTimeout(item.timer);
      item.resolve({
        status: Number(message.status ?? (message.error ? 1 : 0)),
        stdout: String(message.stdout ?? ""),
        stderr: String(message.stderr ?? ""),
        ...(Object.prototype.hasOwnProperty.call(message, "value") ? { value: message.value } : {}),
        ...(message.error ? { error: message.error } : {}),
      });
    });

    const execute = (source, { timeoutMs = 60_000 } = {}) => {
      if (socket.destroyed) return Promise.reject(new Error(`HostLink profile ${name} is disconnected`));
      const id = String(endpoint.nextRequestId++);
      return new Promise((resolve, reject) => {
        const effectiveTimeout = Math.max(1, Number(timeoutMs) || 60_000);
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`HostLink execution ${id} timed out after ${effectiveTimeout}ms`));
        }, effectiveTimeout);
        pending.set(id, { resolve, reject, timer });
        try {
          socket.write(encodeHostLinkMessage({ type: "execute", id, source: String(source) }));
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    };

    const adapter = {
      description: `connected ${language} interactive execution profile`,
      execute,
    };
    attachConnectedProfile(name, adapter, {
      connectionId: endpoint.connectionId,
      kind: "interactive",
      language,
      description: `connected ${language} interactive execution profile`,
    });
    endpoints.set(name, endpoint);

    socket.on("data", (chunk) => {
      try { decoder.push(chunk); }
      catch { removeEndpoint(endpoint); }
    });
    socket.resume();
    if (rest?.length) {
      try { decoder.push(rest); }
      catch { removeEndpoint(endpoint); return; }
    }
    socket.once("end", () => removeEndpoint(endpoint));
    socket.once("close", () => removeEndpoint(endpoint));
    socket.once("error", () => removeEndpoint(endpoint));
  };

  const createHttpExecutionEndpoint = ({ name, language }) => {
    replaceEndpoint(name);
    const pending = new Map();
    const queue = [];
    const endpoint = {
      kind: "execution",
      transport: "http-poll",
      name,
      language,
      shell: "",
      connectionId: newConnectionId(),
      sessionId: `hs${crypto.randomBytes(12).toString("hex")}`,
      connectedAt: Date.now(),
      busy: false,
      nextRequestId: 1,
      waitingPolls: new Set(),
      livenessTimer: null,
      rejectPending(error) {
        for (const item of pending.values()) {
          clearTimeout(item.timer);
          item.reject(error);
        }
        pending.clear();
      },
      closeTransport() {
        clearTimeout(endpoint.livenessTimer);
        for (const waiting of endpoint.waitingPolls) {
          clearTimeout(waiting.timer);
          if (!waiting.res.writableEnded) sendJson(waiting.res, { sessionId: endpoint.sessionId, closed: true }, { status: 410 });
        }
        endpoint.waitingPolls.clear();
      },
    };

    const touch = () => {
      clearTimeout(endpoint.livenessTimer);
      endpoint.livenessTimer = setTimeout(() => removeEndpoint(endpoint), 60_000);
      endpoint.livenessTimer.unref?.();
    };

    const flushPolls = () => {
      while (endpoint.waitingPolls.size > 0 && queue.length > 0) {
        const waiting = endpoint.waitingPolls.values().next().value;
        endpoint.waitingPolls.delete(waiting);
        clearTimeout(waiting.timer);
        const command = queue.shift();
        if (!waiting.res.writableEnded) sendJson(waiting.res, { sessionId: endpoint.sessionId, command });
      }
    };

    endpoint.resolveResult = (message) => {
      if (message?.type !== "result" || message.id == null) return false;
      const key = String(message.id);
      const item = pending.get(key);
      if (!item) return false;
      pending.delete(key);
      clearTimeout(item.timer);
      item.resolve({
        status: Number(message.status ?? (message.error ? 1 : 0)),
        stdout: String(message.stdout ?? ""),
        stderr: String(message.stderr ?? ""),
        ...(Object.prototype.hasOwnProperty.call(message, "value") ? { value: message.value } : {}),
        ...(message.error ? { error: message.error } : {}),
      });
      return true;
    };

    endpoint.holdPoll = (res) => {
      touch();
      if (queue.length) {
        sendJson(res, { sessionId: endpoint.sessionId, command: queue.shift() });
        return;
      }
      const waiting = { res, timer: null };
      const timer = setTimeout(() => {
        if (!endpoint.waitingPolls.delete(waiting)) return;
        if (!res.writableEnded) sendJson(res, { sessionId: endpoint.sessionId, idle: true });
      }, 15_000);
      timer.unref?.();
      waiting.timer = timer;
      endpoint.waitingPolls.add(waiting);
      res.once("close", () => {
        if (!endpoint.waitingPolls.delete(waiting)) return;
        clearTimeout(waiting.timer);
      });
    };

    const execute = (source, { timeoutMs = 60_000 } = {}) => {
      const id = String(endpoint.nextRequestId++);
      return new Promise((resolve, reject) => {
        const effectiveTimeout = Math.max(1, Number(timeoutMs) || 60_000);
        const timer = setTimeout(() => {
          pending.delete(id);
          const queuedIndex = queue.findIndex((item) => String(item.id) === id);
          if (queuedIndex >= 0) queue.splice(queuedIndex, 1);
          reject(new Error(`HostLink execution ${id} timed out after ${effectiveTimeout}ms`));
        }, effectiveTimeout);
        pending.set(id, { resolve, reject, timer });
        queue.push({ type: "execute", id, source: String(source) });
        touch();
        flushPolls();
      });
    };

    attachConnectedProfile(name, {
      description: `connected ${language} interactive execution profile`,
      execute,
    }, {
      connectionId: endpoint.connectionId,
      kind: "interactive",
      language,
      description: `connected ${language} interactive execution profile`,
    });
    endpoints.set(name, endpoint);
    httpSessions.set(endpoint.sessionId, endpoint);
    touch();
    return endpoint;
  };

  const handleHttpExecutionRequest = async (req, res) => {
    let message;
    try {
      message = await readJsonRequest(req);
    } catch (error) {
      sendJson(res, { error: String(error?.message || error) }, { status: error?.code === "ERR_HOST_LINK_BODY_TOO_LARGE" ? 413 : 400 });
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      sendJson(res, { error: "HostLink HTTP execution request must be a JSON object" }, { status: 400 });
      return;
    }

    let endpoint = message.sessionId ? httpSessions.get(String(message.sessionId)) : null;
    if (!endpoint) {
      if (message.sessionId) {
        sendJson(res, { error: "HostLink HTTP execution session not found" }, { status: 404 });
        return;
      }
      const name = String(message.profile || "").trim().toLowerCase();
      const language = String(message.language || "").trim().toLowerCase();
      if (!PROFILE_RE.test(name) || !LANGUAGE_RE.test(language)) {
        sendJson(res, { error: "HostLink HTTP execution requires valid profile and language" }, { status: 400 });
        return;
      }
      endpoint = createHttpExecutionEndpoint({ name, language });
      sendJson(res, { sessionId: endpoint.sessionId, registered: true });
      return;
    }

    if (message.close === true) {
      removeEndpoint(endpoint);
      sendJson(res, { sessionId: endpoint.sessionId, closed: true });
      return;
    }
    if (message.result && typeof message.result === "object") endpoint.resolveResult(message.result);
    endpoint.holdPoll(res);
  };

  const acceptLegacyProxy = (endpoint, proxy, rest = Buffer.alloc(0)) => {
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

  const acceptMessageProxy = (endpoint, proxy, rest = Buffer.alloc(0)) => {
    const id = `s${endpoint.nextStreamId++}`;
    const stream = { id, proxy, remoteClosed: false };
    endpoint.streams.set(id, stream);
    proxy.write(`HOSTLINK/1 READY ${endpoint.shell}\n`);
    endpoint.send({ type: "stream.open", id });

    const sendData = (chunk) => {
      if (!chunk?.length || endpoint.streams.get(id) !== stream) return;
      endpoint.send({ type: "stream.data", id, data: encodeHostLinkBytes(chunk) });
    };
    const cleanup = () => {
      if (endpoint.streams.get(id) !== stream) return;
      endpoint.streams.delete(id);
      if (!stream.remoteClosed && !endpoint.socket.destroyed) {
        try { endpoint.send({ type: "stream.end", id }); } catch {}
      }
    };

    proxy.on("data", sendData);
    proxy.once("end", cleanup);
    proxy.once("close", cleanup);
    proxy.once("error", cleanup);
    if (rest.length) sendData(rest);
    proxy.resume();
  };

  const acceptProxy = (endpoint, proxy, rest = Buffer.alloc(0)) => {
    if (endpoint.transport === "message") acceptMessageProxy(endpoint, proxy, rest);
    else acceptLegacyProxy(endpoint, proxy, rest);
  };

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      sendText(res, "Bad Request\n", { status: 400 });
      return;
    }
    if (pathname === HOST_LINK_HTTP_EXEC_PATH) {
      if (req.method !== "POST") {
        sendText(res, "Method Not Allowed\n", { status: 405, headers: { allow: "POST" } });
        return;
      }
      void handleHttpExecutionRequest(req, res);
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
    if (pathname === HOST_LINK_EXEC_BOOTSTRAP_PATH) {
      let requestUrl;
      try {
        requestUrl = new URL(req.url || "/", "http://localhost");
      } catch {
        sendText(res, "Bad Request\n", { status: 400 });
        return;
      }
      const profile = String(requestUrl.searchParams.get("profile") || "").trim().toLowerCase();
      if (!PROFILE_RE.test(profile)) {
        sendText(res, "Missing or invalid ?profile=<lowercase-profile-name>\n", { status: 400 });
        return;
      }
      sendText(res, renderHostLinkJavaScriptExecBootstrap({
        url: publicRequestUrl(req, HOST_LINK_CONNECT_PATH, boundPort).replace(/^http:/, "ws:").replace(/^https:/, "wss:"),
        profile,
      }), { headers: { "cache-control": "no-store" } });
      return;
    }
    if (pathname === HOST_LINK_PYTHON_EXEC_BOOTSTRAP_PATH) {
      let requestUrl;
      try {
        requestUrl = new URL(req.url || "/", "http://localhost");
      } catch {
        sendText(res, "Bad Request\n", { status: 400 });
        return;
      }
      const profile = String(requestUrl.searchParams.get("profile") || "").trim().toLowerCase();
      if (!PROFILE_RE.test(profile)) {
        sendText(res, "Missing or invalid ?profile=<lowercase-profile-name>\n", { status: 400 });
        return;
      }
      sendText(res, renderHostLinkPythonExecBootstrap({
        url: publicRequestUrl(req, HOST_LINK_CONNECT_PATH, boundPort).replace(/^http:/, "ws:").replace(/^https:/, "wss:"),
        profile,
      }), { headers: { "cache-control": "no-store" } });
      return;
    }
    if (pathname === HOST_LINK_WOLFRAM_EXEC_BOOTSTRAP_PATH) {
      let requestUrl;
      try {
        requestUrl = new URL(req.url || "/", "http://localhost");
      } catch {
        sendText(res, "Bad Request\n", { status: 400 });
        return;
      }
      const profile = String(requestUrl.searchParams.get("profile") || "").trim().toLowerCase();
      if (!PROFILE_RE.test(profile)) {
        sendText(res, "Missing or invalid ?profile=<lowercase-profile-name>\n", { status: 400 });
        return;
      }
      sendText(res, renderHostLinkWolframExecBootstrap({
        url: publicRequestUrl(req, HOST_LINK_HTTP_EXEC_PATH, boundPort),
        profile,
      }), { headers: { "cache-control": "no-store" } });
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
        const handshake = parseRemoteHandshake(line);
        if (handshake.kind === "execution") acceptExecutionRemote(handshake, stream, rest);
        else if (handshake.kind === "shell") acceptMessageShellRemote(handshake, stream, rest);
        else acceptLegacyRemote(handshake, stream, rest);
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
      if (!endpoint || endpoint.disconnected || endpoint.socket?.destroyed) {
        writeHttpError(socket, "404 Not Found", "HostLink profile not connected");
        return;
      }
      if (endpoint.kind === "execution") {
        writeHttpError(socket, "409 Conflict", "HostLink interactive profile does not expose a shell stream");
        return;
      }
      if (endpoint.transport !== "message" && endpoint.busy) {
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
      return [...endpoints.values()].map(({ name, kind = "shell", shell, language = "", connectedAt, busy }) => ({
        name,
        kind,
        shell,
        language,
        connectedAt,
        busy,
      }));
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const endpoint of endpoints.values()) {
        detachConnectedProfile(endpoint.name, endpoint.connectionId);
        endpoint.proxy?.destroy();
        endpoint.closeTransport?.();
        endpoint.socket?.destroy?.();
      }
      endpoints.clear();
      httpSessions.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  });
}
