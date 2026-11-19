import crypto from "node:crypto";
import fs from "node:fs";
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
import { newConnectionId, rejectAllPending, settlePendingResult } from "./link-endpoint.mjs";
import { createHttpPollExecutionEndpoint, handleHttpExecutionRequest as handleHttpExecution } from "./link-http-exec.mjs";

export const HOST_LINK_PROTOCOL_VERSION = 1;
export const HOST_LINK_PUBLIC_PREFIX = "/host-link";
export const HOST_LINK_CONNECT_PATH = `${HOST_LINK_PUBLIC_PREFIX}/connect`;
export const HOST_LINK_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.js`;
export const HOST_LINK_PYTHON_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.py`;
export const HOST_LINK_WOLFRAM_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.wl`;
export const HOST_LINK_HTTP_EXEC_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec-http`;
const INTERACTIVE_BOOTSTRAP_PATHS = new Set([HOST_LINK_EXEC_BOOTSTRAP_PATH, HOST_LINK_PYTHON_EXEC_BOOTSTRAP_PATH, HOST_LINK_WOLFRAM_EXEC_BOOTSTRAP_PATH]);
export const HOST_LINK_INTERNAL_OPEN_PATH = "/__host-link/open";
export const HOST_LINK_NATIVE_TARGETS = Object.freeze(["darwin-arm64", "darwin-x86_64", "windows-x86_64"]);
export const HOST_LINK_NATIVE_PROTOCOL_VERSION = 3;
const HOST_LINK_FILE_CHUNK_BYTES = 64 * 1024;

const PROFILE_RE = /^[a-z][a-z0-9-]*$/;
const LANGUAGE_RE = /^[a-z][a-z0-9+_.-]*$/;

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

function nativeTargetFromArtifact(artifact) {
  const suffixes = [`.v${HOST_LINK_NATIVE_PROTOCOL_VERSION}.exe`, `.v${HOST_LINK_NATIVE_PROTOCOL_VERSION}`];
  for (const suffix of suffixes) {
    if (!artifact.endsWith(suffix)) continue;
    const target = artifact.slice(0, -suffix.length);
    return /^[a-z0-9_-]+$/.test(target) ? target : "";
  }
  return "";
}

function loadNativeHelpers(nativeDir) {
  const baseUrl = nativeDir instanceof URL
    ? new URL(nativeDir.href.endsWith("/") ? nativeDir.href : `${nativeDir.href}/`)
    : pathToFileURL(`${path.resolve(String(nativeDir))}${path.sep}`);
  const helpers = new Map();
  let entries;
  try {
    entries = fs.readdirSync(baseUrl, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return helpers;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const target = nativeTargetFromArtifact(entry.name);
    if (!target) continue;
    const bytes = fs.readFileSync(new URL(entry.name, baseUrl));
    const candidate = {
      target,
      artifact: entry.name,
      bytes,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    };
    const current = helpers.get(target);
    if (!current || candidate.artifact.endsWith(".exe")) helpers.set(target, candidate);
  }
  return helpers;
}

export async function startHostLinkServer({
  host = "127.0.0.1",
  port = Number(process.env.HOST_LINK_HTTP_PORT ?? 0),
  nativeDir = process.env.HOST_LINK_NATIVE_DIR || new URL("./native-bin/", import.meta.url),
  heartbeatIntervalMs = 30_000,
  heartbeatMisses = 3,
} = {}) {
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

  // Feed a connected socket into its message decoder and retire the endpoint on
  // decode failure or socket end/close/error.
  const wireSocketEndpoint = (endpoint, socket, decoder, rest) => {
    // Use WebSocket control frames rather than application messages so every
    // client type can answer while the HostLink protocol remains unchanged.
    // Three unanswered probes mean a silent network failure, not an idle shell.
    const unanswered = new Set();
    const onPong = (payload) => {
      if (unanswered.has(payload.toString("hex"))) unanswered.clear();
    };
    const heartbeat = setInterval(() => {
      if (socket.destroyed) return;
      if (unanswered.size >= heartbeatMisses) {
        removeEndpoint(endpoint);
        return;
      }
      const token = crypto.randomBytes(8);
      unanswered.add(token.toString("hex"));
      try { socket.ping(token); }
      catch { removeEndpoint(endpoint); }
    }, heartbeatIntervalMs);
    heartbeat.unref();
    socket.on("pong", onPong);
    socket.once("close", () => {
      clearInterval(heartbeat);
      socket.off("pong", onPong);
    });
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
        rejectAllPending(fileRequests, error);
      },
    };

    // The timeout bounds inactivity rather than total transfer time: every chunk
    // that moves re-arms it, so a large file over a slow link is not abandoned
    // (and left streaming orphaned chunks) while it is still making progress.
    const openFileRequest = (kind, { path = "", size = null, missingOk = false, timeoutMs = 60_000 } = {}) => {
      const id = `f${endpoint.nextFileId++}`;
      let request = null;
      const promise = new Promise((resolve, reject) => {
        request = {
          id, kind, path, size, transferred: 0, startedAt: Date.now(),
          missingOk, chunks: [], resolve, reject, timer: null, touch: null,
        };
        fileRequests.set(id, request);
      });
      request.touch = () => {
        if (fileRequests.get(id) !== request) return;
        clearTimeout(request.timer);
        request.timer = setTimeout(() => {
          if (fileRequests.get(id) !== request) return;
          fileRequests.delete(id);
          request.reject(new Error(`HostLink file ${kind} ${id} timed out after ${timeoutMs}ms without progress`));
        }, timeoutMs);
      };
      request.touch();
      return { id, promise, touch: request.touch, advance: (bytes) => { request.transferred += bytes; } };
    };

    const fileOps = Object.freeze({
      async readBytes(filePath, { missingOk = false } = {}) {
        const request = openFileRequest("read", { path: String(filePath), missingOk });
        await endpoint.sendAsync({ type: "file.read", id: request.id, path: String(filePath) });
        return request.promise;
      },
      async writeBytes(filePath, value) {
        const bytes = Buffer.from(value);
        const request = openFileRequest("write", { path: String(filePath), size: bytes.length });
        await endpoint.sendAsync({ type: "file.write.open", id: request.id, path: String(filePath), size: bytes.length });
        for (let offset = 0; offset < bytes.length; offset += HOST_LINK_FILE_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + HOST_LINK_FILE_CHUNK_BYTES));
          await endpoint.sendAsync({ type: "file.write.data", id: request.id, data: encodeHostLinkBytes(chunk) });
          request.advance(chunk.length);
          request.touch();
        }
        await endpoint.sendAsync({ type: "file.write.commit", id: request.id });
        request.touch();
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
        if (request?.kind === "read") {
          const bytes = decodeHostLinkBytes(message.data);
          request.chunks.push(bytes);
          request.transferred += bytes.length;
          request.touch();
        }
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

    const transfers = () => [...fileRequests.values()]
      .filter((request) => request.kind === "read" || request.kind === "write")
      .map(({ id, kind, path, size, transferred, startedAt }) => ({
        id,
        direction: kind,
        path,
        bytes: transferred,
        ...(size == null ? {} : { totalBytes: size }),
        startedAt,
      }));

    const adapter = createHostLinkProfileAdapter({ name, shell, host, port: boundPort });
    attachConnectedProfile(name, adapter, {
      connectionId: endpoint.connectionId,
      shell,
      files: true,
      ...(supportsFileRpc ? { fileOps, transfers } : {}),
      kind: "shell",
      language: shell === "pwsh" ? "powershell" : "shell",
      description: `connected HostLink ${shell} multiplexed profile`,
    });
    endpoints.set(name, endpoint);
    wireSocketEndpoint(endpoint, socket, decoder, rest);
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
        rejectAllPending(pending, error);
      },
    };

    const decoder = createHostLinkMessageDecoder((message) => {
      settlePendingResult(pending, message);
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

    wireSocketEndpoint(endpoint, socket, decoder, rest);
  };

  const handleHttpExecutionRequest = (req, res) => handleHttpExecution(req, res, {
    findSession: (sessionId) => httpSessions.get(sessionId),
    register: ({ name, language }) => {
      replaceEndpoint(name);
      const description = `connected ${language} interactive execution profile`;
      const endpoint = createHttpPollExecutionEndpoint({ name, language, onIdle: removeEndpoint });
      attachConnectedProfile(name, { description, execute: endpoint.execute }, {
        connectionId: endpoint.connectionId,
        kind: "interactive",
        language,
        description,
      });
      endpoints.set(name, endpoint);
      httpSessions.set(endpoint.sessionId, endpoint);
      endpoint.touch();
      return endpoint;
    },
    remove: removeEndpoint,
  });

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

  const serverSockets = new Set();
  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      sendText(res, "Bad Request\n", { status: 400 });
      return;
    }
    // The interactive bootstraps and the HTTP execution transport are loaded
    // from a page's own console (fetch(...).then(eval)), so a browser must be
    // allowed to read them cross-origin. They carry no secret: the WebSocket
    // endpoint they point to accepts any origin anyway.
    if (pathname === HOST_LINK_HTTP_EXEC_PATH || INTERACTIVE_BOOTSTRAP_PATHS.has(pathname)) {
      res.setHeader("access-control-allow-origin", "*");
      if (req.method === "OPTIONS") {
        res.setHeader("access-control-allow-methods", pathname === HOST_LINK_HTTP_EXEC_PATH ? "POST" : "GET");
        res.setHeader("access-control-allow-headers", "content-type");
        res.setHeader("access-control-max-age", "600");
        res.statusCode = 204;
        res.end();
        return;
      }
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
      const nativeHelpers = loadNativeHelpers(nativeDir);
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
      const nativeHelpers = loadNativeHelpers(nativeDir);
      const helpers = [...nativeHelpers.values()].map((helper) => ({
        target: helper.target,
        sha256: helper.sha256,
        url: publicRequestUrl(req, `${HOST_LINK_PUBLIC_PREFIX}/bin/${helper.target}`, boundPort),
      }));
      sendText(res, renderHostLinkCmdScript({
        url: publicRequestUrl(req, HOST_LINK_CONNECT_PATH, boundPort),
        nativeHelpers: helpers,
      }), { filename: "connect.cmd" });
      return;
    }
    const renderExecBootstrap = {
      [HOST_LINK_EXEC_BOOTSTRAP_PATH]: renderHostLinkJavaScriptExecBootstrap,
      [HOST_LINK_PYTHON_EXEC_BOOTSTRAP_PATH]: renderHostLinkPythonExecBootstrap,
      [HOST_LINK_WOLFRAM_EXEC_BOOTSTRAP_PATH]: renderHostLinkWolframExecBootstrap,
    }[pathname];
    if (renderExecBootstrap) {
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
      // Wolfram posts over plain HTTP; the JavaScript and Python bootstraps open a WebSocket.
      const url = pathname === HOST_LINK_WOLFRAM_EXEC_BOOTSTRAP_PATH
        ? publicRequestUrl(req, HOST_LINK_HTTP_EXEC_PATH, boundPort)
        : publicRequestUrl(req, HOST_LINK_CONNECT_PATH, boundPort).replace(/^http:/, "ws:").replace(/^https:/, "wss:");
      sendText(res, renderExecBootstrap({ url, profile }), { headers: { "cache-control": "no-store" } });
      return;
    }
    if (pathname === HOST_LINK_CONNECT_PATH) {
      sendText(res, "HostLink requires WebSocket Upgrade\n", { status: 426, headers: { upgrade: "websocket" } });
      return;
    }
    if (pathname.startsWith(`${HOST_LINK_PUBLIC_PREFIX}/bin/`)) {
      const target = pathname.slice(`${HOST_LINK_PUBLIC_PREFIX}/bin/`.length);
      const helper = loadNativeHelpers(nativeDir).get(target);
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

  server.on("connection", (socket) => {
    serverSockets.add(socket);
    socket.once("close", () => serverSockets.delete(socket));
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
      for (const socket of serverSockets) socket.destroy();
      serverSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  });
}
