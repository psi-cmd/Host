import { captureCallProgress } from "../apply/trace.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { attachConnectedProfile, detachConnectedProfile } from "../runtime.mjs";
import {
  renderHostLinkCmdScript,
  renderHostLinkPowerShellScript,
  renderHostLinkShellScript,
} from "./bootstrap.mjs";
import { renderHostLinkJavaScriptExecBootstrap } from "./exec-bootstrap.mjs";
import { renderHostLinkPythonExecBootstrap } from "./exec-python-bootstrap.mjs";
import { renderHostLinkWolframExecBootstrap } from "./exec-wolfram-bootstrap.mjs";
import { resolvePublicOrigin } from "../../shared/public-origin.mjs";
import { createHostLinkProfileAdapter, normalizeHostLinkShell } from "./profile.mjs";
import { WebSocketServer } from "ws";
import {
  HOST_LINK_BINARY,
  HOST_LINK_CHUNK_BYTES,
  HOST_LINK_ERROR,
  HOST_LINK_MAX_MESSAGE_BYTES,
  HOST_LINK_SUBPROTOCOL,
  HostLinkRpcError,
  createHostLinkConnection,
} from "./rpc.mjs";
import { executionOutcome, executionTimeoutError, newConnectionId } from "./endpoint.mjs";
import { createHttpPollExecutionEndpoint, handleHttpExecutionRequest as handleHttpExecution, readJsonRequest, sendJson } from "./http-exec.mjs";
import { createHostLinkAuth, setActiveHostLinkAuth } from "./auth.mjs";
import { bearerToken, ensureLocalToken, localTokenFile } from "../../shared/local-token.mjs";

export const HOST_LINK_PROTOCOL_VERSION = 2;
export const HOST_LINK_PUBLIC_PREFIX = "/host-link";
export const HOST_LINK_CONNECT_PATH = `${HOST_LINK_PUBLIC_PREFIX}/connect`;
export const HOST_LINK_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.js`;
export const HOST_LINK_PYTHON_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.py`;
export const HOST_LINK_WOLFRAM_EXEC_BOOTSTRAP_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec.wl`;
export const HOST_LINK_HTTP_EXEC_PATH = `${HOST_LINK_PUBLIC_PREFIX}/exec-http`;
const INTERACTIVE_BOOTSTRAP_PATHS = new Set([HOST_LINK_EXEC_BOOTSTRAP_PATH, HOST_LINK_PYTHON_EXEC_BOOTSTRAP_PATH, HOST_LINK_WOLFRAM_EXEC_BOOTSTRAP_PATH]);
export const HOST_LINK_INTERNAL_OPEN_PATH = "/__host-link/open";
// Pairing administration; it answers only a request that carries the local token.
export const HOST_LINK_ADMIN_PREFIX = `${HOST_LINK_PUBLIC_PREFIX}/admin/`;
export const HOST_LINK_NATIVE_TARGETS = Object.freeze(["darwin-arm64", "darwin-x86_64", "windows-x86_64"]);
export const HOST_LINK_NATIVE_PROTOCOL_VERSION = 5;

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

function isWebSocketUpgrade(req) {
  const upgrade = String(req.headers.upgrade || "").trim().toLowerCase();
  const connection = String(req.headers.connection || "").toLowerCase();
  return upgrade === "websocket" && connection.split(",").some((part) => part.trim() === "upgrade");
}

function offeredSubprotocols(req) {
  return String(req.headers["sec-websocket-protocol"] || "").split(",").map((value) => value.trim()).filter(Boolean);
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
  auth = createHostLinkAuth(),
} = {}) {
  // The gateway creates the local token too; Host also runs without a gateway,
  // and its local consoles open the sidecar with that token.
  try {
    ensureLocalToken(localTokenFile());
  } catch (error) {
    console.error(`HostLink: no local token (${error.message}); local consoles cannot open.`);
  }
  const endpoints = new Map();
  const httpSessions = new Map();
  const retiredHttpSessions = new Map();
  let closed = false;
  let boundPort = 0;

  // An HTTP session that was replaced or closed answers 410 (stop); one that
  // expired or never existed answers 404 (register again).
  const retireHttpSession = (sessionId, reason) => {
    if (!sessionId) return;
    retiredHttpSessions.set(sessionId, reason);
    while (retiredHttpSessions.size > 256) retiredHttpSessions.delete(retiredHttpSessions.keys().next().value);
  };

  // `reason` is "replaced" or "closed" when the remote must stop, else "".
  const dropEndpoint = (endpoint, error, { reason = "" } = {}) => {
    if (endpoints.get(endpoint.name) === endpoint) endpoints.delete(endpoint.name);
    if (endpoint.sessionId) {
      httpSessions.delete(endpoint.sessionId);
      if (reason) retireHttpSession(endpoint.sessionId, reason);
    }
    detachConnectedProfile(endpoint.name, endpoint.connectionId);
    endpoint.retire?.(error, { reason });
  };

  const removeEndpoint = (endpoint, error = new Error(`HostLink profile ${endpoint.name} disconnected`), { reason = "" } = {}) => {
    if (endpoints.get(endpoint.name) !== endpoint) return;
    dropEndpoint(endpoint, error, { reason });
  };

  const replaceEndpoint = (name) => {
    const previous = endpoints.get(name);
    if (!previous) return;
    dropEndpoint(previous, new Error(`HostLink profile ${name} was replaced by a newer connection`), { reason: "replaced" });
  };

  // WebSocket Ping/Pong probes liveness; three unanswered probes mean a silent
  // network failure, not an idle shell.
  const startHeartbeat = (endpoint, ws) => {
    const unanswered = new Set();
    const onPong = (payload) => {
      if (unanswered.has(Buffer.from(payload).toString("hex"))) unanswered.clear();
    };
    const heartbeat = setInterval(() => {
      if (ws.readyState !== ws.OPEN) return;
      if (unanswered.size >= heartbeatMisses) {
        // A dead peer never answers a close handshake: drop the socket.
        removeEndpoint(endpoint);
        ws.terminate();
        return;
      }
      const token = crypto.randomBytes(8);
      unanswered.add(token.toString("hex"));
      try { ws.ping(token); }
      catch { removeEndpoint(endpoint); }
    }, heartbeatIntervalMs);
    heartbeat.unref();
    ws.on("pong", onPong);
    ws.once("close", () => {
      clearInterval(heartbeat);
      ws.off("pong", onPong);
    });
  };

  // Close a WebSocket endpoint: fail its pending work with `error`, end its
  // shell channels, and tell a replaced remote to stop instead of reconnecting.
  const retireSocketEndpoint = (endpoint, error, { reason }) => {
    const replaced = reason === "replaced";
    for (const channel of endpoint.channels?.values?.() || []) channel.close(error);
    endpoint.channels?.clear?.();
    if (replaced) {
      try { endpoint.connection.notify("hostlink.replaced", {}); } catch {}
    }
    endpoint.connection.abort(error, 1000, replaced ? "replaced" : "");
  };

  const acceptShellRemote = ({ name, shell }, ws, connection) => {
    replaceEndpoint(name);
    const channels = new Map();
    const endpoint = {
      kind: "shell",
      transport: "message",
      name,
      shell,
      connectionId: newConnectionId(),
      connection,
      ws,
      channels,
      connectedAt: Date.now(),
      retire: (error, options) => retireSocketEndpoint(endpoint, error, options),
    };

    // The timeout bounds inactivity rather than total transfer time: every chunk
    // that moves re-arms it, so a large file over a slow link is not abandoned
    // while it is still making progress.
    const openFileRequest = (kind, method, params, { path: filePath = "", size = null, missingOk = false, timeoutMs = 60_000 } = {}) => {
      const entry = connection.request(method, params, {
        kind, path: filePath, size, missingOk, transferred: 0, startedAt: Date.now(), chunks: [], timer: null,
      });
      const abort = new AbortController();
      entry.abort = abort;
      entry.promise.catch(() => {}).finally(() => abort.abort(new Error(`HostLink file ${kind} ${entry.id} ended`)));
      const report = kind === "read" || kind === "write" ? captureCallProgress() : undefined;
      entry.touch = () => {
        if (entry.settled) return;
        report?.({ phase: kind, done: entry.transferred, total: size, unit: "bytes" });
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          connection.cancel(entry.id, new Error(`HostLink file ${kind} ${entry.id} timed out after ${timeoutMs}ms without progress`));
        }, timeoutMs);
      };
      entry.touch();
      return entry;
    };

    const fileError = (kind, error) => (error instanceof HostLinkRpcError
      ? new Error(error.message || `HostLink file ${kind} failed with code ${error.code}`)
      : error);

    const fileOps = Object.freeze({
      async readBytes(filePath, { missingOk = false } = {}) {
        const entry = openFileRequest("read", "file.read", { path: String(filePath) }, { path: String(filePath), missingOk });
        entry.onResult = (result) => {
          const bytes = Buffer.concat(entry.chunks);
          if (Number(result?.size) !== bytes.length) {
            connection.settle(entry.id, new HostLinkRpcError(HOST_LINK_ERROR.protocol, `HostLink file read ${entry.id} announced ${result?.size} bytes but delivered ${bytes.length}`));
            return;
          }
          connection.settle(entry.id, bytes, { isError: false });
        };
        entry.onError = (error) => {
          if (error.code === HOST_LINK_ERROR.notFound && missingOk) connection.settle(entry.id, null, { isError: false });
          else connection.settle(entry.id, fileError("read", error));
        };
        return entry.promise;
      },
      async writeBytes(filePath, value) {
        const bytes = Buffer.from(value);
        const entry = openFileRequest("write", "file.write", { path: String(filePath), size: bytes.length }, { path: String(filePath), size: bytes.length });
        entry.onError = (error) => connection.settle(entry.id, fileError("write", error));
        const sending = (async () => {
          for (let offset = 0; offset < bytes.length; offset += HOST_LINK_CHUNK_BYTES) {
            if (entry.settled) return;
            const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + HOST_LINK_CHUNK_BYTES));
            await connection.sendData(HOST_LINK_BINARY.file, entry.id, chunk, { signal: entry.abort.signal });
            entry.transferred += chunk.length;
            entry.touch();
          }
        })();
        sending.catch((error) => connection.settle(entry.id, error));
        await entry.promise;
      },
      async remove(filePath) {
        const entry = openFileRequest("remove", "file.remove", { path: String(filePath) });
        entry.onError = (error) => connection.settle(entry.id, fileError("remove", error));
        await entry.promise;
      },
    });

    const transfers = () => [...connection.requests.values()]
      .filter((entry) => entry.kind === "read" || entry.kind === "write")
      .map(({ id, kind, path: filePath, size, transferred, startedAt }) => ({
        id,
        direction: kind,
        path: filePath,
        bytes: transferred,
        ...(size == null ? {} : { totalBytes: size }),
        startedAt,
      }));

    connection.onBinary = ({ kind, channel, payload }) => {
      if (kind === HOST_LINK_BINARY.shell) {
        channels.get(channel)?.output(payload);
        return;
      }
      if (kind === HOST_LINK_BINARY.file) {
        const entry = connection.requests.get(channel);
        if (entry?.kind !== "read") return;
        entry.chunks.push(Buffer.from(payload));
        entry.transferred += payload.length;
        entry.touch();
      }
    };
    connection.onNotification = (method, params) => {
      if (method === "shell.exit") channels.get(Number(params?.channel))?.exited();
    };

    const adapter = createHostLinkProfileAdapter({ name, shell, host, port: boundPort });
    attachConnectedProfile(name, adapter, {
      connectionId: endpoint.connectionId,
      shell,
      fileOps,
      transfers,
      kind: "shell",
      language: shell === "pwsh" ? "powershell" : "shell",
      description: `connected HostLink ${shell} multiplexed profile`,
    });
    endpoints.set(name, endpoint);
    return endpoint;
  };

  const acceptExecutionRemote = ({ name, language }, ws, connection) => {
    replaceEndpoint(name);
    const endpoint = {
      kind: "execution",
      name,
      language,
      shell: "",
      connectionId: newConnectionId(),
      connection,
      ws,
      connectedAt: Date.now(),
      busy: false,
      retire: (error, options) => retireSocketEndpoint(endpoint, error, options),
    };

    const execute = (source, { timeoutMs = 60_000 } = {}) => {
      if (connection.closed) return Promise.reject(new Error(`HostLink profile ${name} is disconnected`));
      const effectiveTimeout = Math.max(1, Number(timeoutMs) || 60_000);
      const entry = connection.request("exec.run", { source: String(source) }, { kind: "exec" });
      entry.timer = setTimeout(() => connection.cancel(entry.id, executionTimeoutError(entry.id, effectiveTimeout)), effectiveTimeout);
      entry.onError = (error) => connection.settle(entry.id, error, { isError: false });
      return entry.promise.then((outcome) => {
        const mapped = executionOutcome(outcome);
        if (mapped.reject) throw mapped.reject;
        return mapped.resolve;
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
    return endpoint;
  };

  const handleHttpExecutionRequest = (req, res) => handleHttpExecution(req, res, {
    authorize: (params) => auth.authorizeHttpHello({ params, req }),
    findSession: (sessionId) => httpSessions.get(sessionId),
    retiredReason: (sessionId) => retiredHttpSessions.get(sessionId) || "",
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
    close: (endpoint) => {
      removeEndpoint(endpoint, new Error(`HostLink profile ${endpoint.name} closed its session`), { reason: "closed" });
    },
  });

  // A hello is the first message on every HostLink WebSocket. Until it is
  // answered the remote sends nothing else.
  const acceptRemote = (ws, req) => {
    let endpoint = null;
    let helloSeen = false;
    const pairingAbort = new AbortController();

    // The hello is answered only once the remote is allowed in: at once for a
    // local, password or device-key connection, after approval for pairing.
    const completeHello = async (id, params, name, kind) => {
      // Keep the socket alive through proxies while a pairing code waits.
      const keepAlive = setInterval(() => { try { ws.ping(); } catch {} }, 30_000);
      keepAlive.unref?.();
      let granted;
      try {
        granted = await auth.authorizeHello({
          params,
          req,
          signal: pairingAbort.signal,
          onPairing: (pairing) => connection.notify("hostlink.pairing", pairing),
        });
      } catch (error) {
        if (connection.closed) return;
        connection.respondError(id, HOST_LINK_ERROR.unauthorized, error.message, { reason: error.reason || "unauthorized" });
        connection.close(1008, "authentication failed");
        return;
      } finally {
        clearInterval(keepAlive);
      }
      if (connection.closed) return;
      try {
        if (kind === "shell") {
          endpoint = acceptShellRemote({ name, shell: normalizeHostLinkShell(params?.shell) }, ws, connection);
        } else if (kind === "exec") {
          const language = String(params?.language || "").trim().toLowerCase();
          if (!LANGUAGE_RE.test(language)) throw new Error("HostLink execution language is invalid");
          endpoint = acceptExecutionRemote({ name, language }, ws, connection);
        } else {
          throw new Error("HostLink hello kind must be shell or exec");
        }
      } catch (error) {
        connection.respondError(id, HOST_LINK_ERROR.invalidParams, error.message);
        connection.close(1008, "invalid hello");
        return;
      }
      startHeartbeat(endpoint, ws);
      connection.respond(id, { session: endpoint.connectionId, ...(granted.deviceKey ? { deviceKey: granted.deviceKey } : {}) });
    };

    const connection = createHostLinkConnection(ws, {
      onBinary: (message) => endpoint?.connection.onBinary?.(message),
      onNotification: (method, params) => endpoint?.connection.onNotification?.(method, params),
      onRequest: (id, method, params) => {
        if (endpoint || helloSeen || method !== "hostlink.hello") {
          connection.abort(new Error("HostLink protocol error: unexpected request"), 1002, "unexpected request");
          return;
        }
        helloSeen = true;
        clearTimeout(helloTimer);
        const name = String(params?.profile || "").trim().toLowerCase();
        const kind = String(params?.kind || "");
        if (!PROFILE_RE.test(name)) {
          connection.respondError(id, HOST_LINK_ERROR.invalidParams, "HostLink profile name must be lowercase letters, digits, and hyphens");
          connection.close(1008, "invalid profile");
          return;
        }
        void completeHello(id, params, name, kind);
      },
      onClose: () => {
        clearTimeout(helloTimer);
        pairingAbort.abort();
        if (endpoint) removeEndpoint(endpoint);
      },
    });
    const helloTimer = setTimeout(() => connection.close(1008, "no hello"), 15_000);
    helloTimer.unref?.();
  };

  // The local console proxy for one shell channel. Host picks the channel (the
  // shell.open request id), so input pipelines right after the open; the
  // channel outlives the request and ends with shell.exit or shell.close.
  const acceptMessageProxy = (endpoint, proxy, rest = Buffer.alloc(0)) => {
    const { connection, channels } = endpoint;
    const channel = connection.allocateId();
    const abort = new AbortController();
    let ended = false;
    const state = {
      output(payload) {
        if (payload.length && !proxy.destroyed) proxy.write(payload);
      },
      exited() {
        if (ended) return;
        ended = true;
        channels.delete(channel);
        abort.abort(new Error("HostLink shell exited"));
        if (!proxy.destroyed) proxy.end();
      },
      close() {
        state.exited();
        proxy.destroy();
      },
    };
    channels.set(channel, state);
    proxy.write(`HOSTLINK/2 READY ${endpoint.shell}\n`);
    const opened = connection.request("shell.open", {}, { id: channel, kind: "shell" });
    opened.promise.catch(() => state.close());

    const sendInput = (chunk) => {
      if (!chunk?.length || ended) return;
      proxy.pause();
      connection.lane(channel, async () => {
        for (let offset = 0; offset < chunk.length && !ended; offset += HOST_LINK_CHUNK_BYTES) {
          await connection.sendData(HOST_LINK_BINARY.shell, channel, chunk.subarray(offset, offset + HOST_LINK_CHUNK_BYTES), { signal: abort.signal });
        }
      }).then(() => { if (!ended) proxy.resume(); }, () => state.close());
    };
    const closeFromHost = () => {
      if (ended) return;
      ended = true;
      channels.delete(channel);
      // Queue behind pending input so the remote sees it before the close.
      connection.lane(channel, async () => {
        try { connection.notify("shell.close", { channel }); } catch {}
      });
    };

    proxy.on("data", sendInput);
    proxy.once("end", closeFromHost);
    proxy.once("close", closeFromHost);
    proxy.once("error", closeFromHost);
    if (rest.length) sendInput(Buffer.from(rest));
    proxy.resume();
  };

  // npm run host:approve and host.link call these with the local token.
  const handlePairingAdmin = async (pathname, req, res) => {
    if (!auth.isLocal(req)) {
      sendText(res, "Not Found\n", { status: 404 });
      return;
    }
    try {
      if (pathname === `${HOST_LINK_ADMIN_PREFIX}pairing` && req.method === "GET") {
        sendJson(res, { mode: auth.mode, pending: auth.pending(), devices: auth.devices() });
      } else if (pathname === `${HOST_LINK_ADMIN_PREFIX}approve` && req.method === "POST") {
        sendJson(res, auth.approve((await readJsonRequest(req, 4096))?.code));
      } else if (pathname === `${HOST_LINK_ADMIN_PREFIX}forget` && req.method === "POST") {
        sendJson(res, { forgotten: auth.forget((await readJsonRequest(req, 4096))?.name) });
      } else {
        sendText(res, "Not Found\n", { status: 404 });
      }
    } catch (error) {
      sendJson(res, { error: String(error?.message || error) }, { status: error?.name === "HostLinkAuthError" ? 404 : 400 });
    }
  };

  const webSocketServer = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: HOST_LINK_MAX_MESSAGE_BYTES,
    handleProtocols: (protocols) => (protocols.has(HOST_LINK_SUBPROTOCOL) ? HOST_LINK_SUBPROTOCOL : false),
  });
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
      if (pathname === HOST_LINK_HTTP_EXEC_PATH) res.setHeader("access-control-expose-headers", "hostlink-session");
      if (req.method === "OPTIONS") {
        res.setHeader("access-control-allow-methods", pathname === HOST_LINK_HTTP_EXEC_PATH ? "POST, DELETE" : "GET");
        res.setHeader("access-control-allow-headers", "content-type, hostlink-session");
        res.setHeader("access-control-max-age", "600");
        res.statusCode = 204;
        res.end();
        return;
      }
    }
    if (pathname.startsWith(HOST_LINK_ADMIN_PREFIX)) {
      void handlePairingAdmin(pathname, req, res);
      return;
    }
    if (pathname === HOST_LINK_HTTP_EXEC_PATH) {
      if (req.method !== "POST" && req.method !== "DELETE") {
        sendText(res, "Method Not Allowed\n", { status: 405, headers: { allow: "POST, DELETE" } });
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
        askPassword: auth.mode === "password" && !auth.isLocal(req),
      }), { filename: "connect.sh" });
      return;
    }
    if (pathname === `${HOST_LINK_PUBLIC_PREFIX}/connect.ps1`) {
      sendText(res, renderHostLinkPowerShellScript({ url: publicRequestUrl(req, HOST_LINK_CONNECT_PATH, boundPort), askPassword: auth.mode === "password" && !auth.isLocal(req) }), { filename: "connect.ps1" });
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
        askPassword: auth.mode === "password" && !auth.isLocal(req),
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
      const askPassword = auth.mode === "password" && !auth.isLocal(req);
      sendText(res, renderExecBootstrap({ url, profile, askPassword, localToken: auth.isLocal(req) ? bearerToken(req) : "" }), { headers: { "cache-control": "no-store" } });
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
      // ws selects a subprotocol only when one is offered, so a client
      // without hostlink.v2 is refused here, before the upgrade.
      if (!offeredSubprotocols(req).includes(HOST_LINK_SUBPROTOCOL)) {
        writeHttpError(socket, "426 Upgrade Required", `HostLink requires the WebSocket subprotocol ${HOST_LINK_SUBPROTOCOL}; download a current bootstrap from ${HOST_LINK_PUBLIC_PREFIX}/`, {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": HOST_LINK_SUBPROTOCOL,
        });
        return;
      }
      webSocketServer.handleUpgrade(req, socket, head, (ws) => acceptRemote(ws, req));
      return;
    }

    if (url.pathname === HOST_LINK_INTERNAL_OPEN_PATH) {
      if (!auth.isLocal(req)) {
        writeHttpError(socket, "401 Unauthorized", "internal HostLink requires the local token");
        return;
      }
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
      if (!endpoint || endpoint.transport === "http-poll" || endpoint.connection?.closed) {
        writeHttpError(socket, "404 Not Found", "HostLink profile not connected");
        return;
      }
      if (endpoint.kind === "execution") {
        writeHttpError(socket, "409 Conflict", "HostLink interactive profile does not expose a shell stream");
        return;
      }
      writeUpgradeAccepted(socket);
      acceptMessageProxy(endpoint, socket, head);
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
  setActiveHostLinkAuth(auth);
  if (auth.mode === "open") {
    console.error("HostLink: no HOST_LINK_PASSWORD and HOST_LINK_PAIRING=false, so any connection forwarded by the gateway can register a profile and receive its commands.");
  }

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
      auth.close();
      setActiveHostLinkAuth(null);
      for (const endpoint of endpoints.values()) {
        detachConnectedProfile(endpoint.name, endpoint.connectionId);
        endpoint.retire?.(new Error("HostLink server closed"), { reason: "" });
      }
      endpoints.clear();
      httpSessions.clear();
      for (const socket of serverSockets) socket.destroy();
      serverSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  });
}
