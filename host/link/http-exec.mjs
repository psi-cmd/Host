import crypto from "node:crypto";
import { executionOutcome, executionTimeoutError, newConnectionId } from "./endpoint.mjs";
import { HOST_LINK_ERROR, HostLinkRpcError, rpcError, rpcRequest, rpcResult } from "./rpc.mjs";

// HTTPS long-poll transport for execution worlds that cannot hold a WebSocket
// (Wolfram). Bodies are HostLink/2 JSON-RPC messages; the session travels in
// the HostLink-Session header.
//
//   POST, no session      body: hostlink.hello request   -> 200 hello response
//   POST, session         body: empty or one exec.run response
//                         -> 200 with one request, 204 after 15 s idle,
//                            410 {reason} when replaced or closed (stop),
//                            404 when unknown or expired (register again)
//   DELETE, session       -> 204, the session is closed

export const HOST_LINK_SESSION_HEADER = "hostlink-session";
const POLL_HOLD_MS = 15_000;
const IDLE_TIMEOUT_MS = 60_000;
const PROFILE_RE = /^[a-z][a-z0-9-]*$/;
const LANGUAGE_RE = /^[a-z][a-z0-9+_.-]*$/;

export function sendJson(res, value, { status = 200, headers = {} } = {}) {
  const body = `${JSON.stringify(value)}\n`;
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  for (const [name, headerValue] of Object.entries(headers)) res.setHeader(name, headerValue);
  res.end(body);
}

function sendEmpty(res, status) {
  res.statusCode = status;
  res.setHeader("cache-control", "no-store");
  res.end();
}

export function readJsonRequest(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(Object.assign(new Error("HostLink HTTP execution request is too large"), { code: "HOST_LINK_BODY_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.once("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text.trim() ? JSON.parse(text) : null);
      } catch (error) {
        reject(error);
      }
    });
    req.once("error", reject);
  });
}

/** Build an HTTP-poll execution endpoint; `onIdle` runs when the remote stops polling. */
export function createHttpPollExecutionEndpoint({ name, language, onIdle }) {
  const pending = new Map();
  const queue = [];
  let nextId = 1;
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
    waitingPolls: new Set(),
    livenessTimer: null,
    // reason "replaced" or "closed" ends the remote for good (410);
    // anything else, such as a server restart, lets it register again (404).
    retire(error, { reason = "" } = {}) {
      clearTimeout(endpoint.livenessTimer);
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(error);
      }
      pending.clear();
      queue.length = 0;
      for (const waiting of endpoint.waitingPolls) {
        clearTimeout(waiting.timer);
        if (waiting.res.writableEnded) continue;
        if (reason) sendJson(waiting.res, { reason }, { status: 410 });
        else sendJson(waiting.res, { error: "HostLink HTTP execution session ended" }, { status: 404 });
      }
      endpoint.waitingPolls.clear();
    },
  };

  endpoint.touch = () => {
    clearTimeout(endpoint.livenessTimer);
    endpoint.livenessTimer = setTimeout(() => onIdle(endpoint), IDLE_TIMEOUT_MS);
    endpoint.livenessTimer.unref?.();
  };

  const flushPolls = () => {
    while (endpoint.waitingPolls.size > 0 && queue.length > 0) {
      const waiting = endpoint.waitingPolls.values().next().value;
      endpoint.waitingPolls.delete(waiting);
      clearTimeout(waiting.timer);
      const request = queue.shift();
      if (!waiting.res.writableEnded) sendJson(waiting.res, request);
    }
  };

  /** Settle a pending exec.run from a JSON-RPC response body; unknown ids are dropped. */
  endpoint.acceptResponse = (message) => {
    const id = Number(message.id);
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    const outcome = message.error
      ? new HostLinkRpcError(message.error.code, message.error.message, message.error.data)
      : message.result;
    const mapped = executionOutcome(outcome);
    if (mapped.reject) item.reject(mapped.reject);
    else item.resolve(mapped.resolve);
  };

  endpoint.holdPoll = (res) => {
    endpoint.touch();
    if (queue.length) {
      sendJson(res, queue.shift());
      return;
    }
    const waiting = { res, timer: null };
    const timer = setTimeout(() => {
      if (!endpoint.waitingPolls.delete(waiting)) return;
      if (!res.writableEnded) sendEmpty(res, 204);
    }, POLL_HOLD_MS);
    timer.unref?.();
    waiting.timer = timer;
    endpoint.waitingPolls.add(waiting);
    res.once("close", () => {
      if (!endpoint.waitingPolls.delete(waiting)) return;
      clearTimeout(waiting.timer);
    });
  };

  endpoint.execute = (source, { timeoutMs = 60_000 } = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const effectiveTimeout = Math.max(1, Number(timeoutMs) || 60_000);
      const timer = setTimeout(() => {
        pending.delete(id);
        const queuedIndex = queue.findIndex((item) => item.id === id);
        if (queuedIndex >= 0) queue.splice(queuedIndex, 1);
        reject(executionTimeoutError(id, effectiveTimeout));
      }, effectiveTimeout);
      pending.set(id, { resolve, reject, timer });
      queue.push(rpcRequest(id, "exec.run", { source: String(source) }));
      endpoint.touch();
      flushPolls();
    });
  };

  return endpoint;
}

/**
 * Serve one HTTP execution request. `findSession(id)` looks up a live endpoint,
 * `retiredReason(id)` names why a gone session ended ("replaced", "closed" or ""),
 * `register({ name, language })` creates and publishes a new one, and
 * `close(endpoint)` retires it at the remote's request.
 */
export async function handleHttpExecutionRequest(req, res, { findSession, retiredReason, register, close, authorize = () => ({}) }) {
  const sessionId = String(req.headers[HOST_LINK_SESSION_HEADER] || "").trim();
  let message;
  try {
    message = await readJsonRequest(req);
  } catch (error) {
    sendJson(res, { error: String(error?.message || error) }, { status: error?.code === "HOST_LINK_BODY_TOO_LARGE" ? 413 : 400 });
    return;
  }

  if (!sessionId) {
    if (req.method !== "POST") {
      sendJson(res, { error: "HostLink HTTP execution requires a HostLink-Session header" }, { status: 400 });
      return;
    }
    const id = message?.id ?? null;
    const params = message?.params || {};
    const name = String(params.profile || "").trim().toLowerCase();
    const language = String(params.language || "").trim().toLowerCase();
    if (message?.jsonrpc !== "2.0" || message?.method !== "hostlink.hello" || params.kind !== "exec"
      || !PROFILE_RE.test(name) || !LANGUAGE_RE.test(language)) {
      sendJson(res, rpcError(id, HOST_LINK_ERROR.invalidParams, "HostLink HTTP execution expects a hostlink.hello request with kind exec, a profile and a language"), { status: 400 });
      return;
    }
    let auth;
    try {
      auth = authorize(params);
    } catch (error) {
      sendJson(res, rpcError(id, HOST_LINK_ERROR.unauthorized, String(error?.message || error), { reason: error?.reason || "unauthorized" }), { status: 401 });
      return;
    }
    // Pairing: the remote shows the code and repeats this hello with the ticket.
    if (auth.pairing) {
      sendJson(res, rpcResult(id, { pairing: auth.pairing }));
      return;
    }
    const endpoint = register({ name, language });
    const result = { session: endpoint.sessionId, ...(auth.deviceKey ? { deviceKey: auth.deviceKey } : {}) };
    sendJson(res, rpcResult(id, result), { headers: { "HostLink-Session": endpoint.sessionId } });
    return;
  }

  const endpoint = findSession(sessionId);
  if (!endpoint) {
    const reason = retiredReason(sessionId);
    if (reason) sendJson(res, { reason }, { status: 410 });
    else sendJson(res, { error: "HostLink HTTP execution session not found" }, { status: 404 });
    return;
  }
  if (req.method === "DELETE") {
    close(endpoint);
    sendEmpty(res, 204);
    return;
  }
  if (message && typeof message === "object" && !Array.isArray(message) && message.id != null && message.method === undefined) {
    endpoint.acceptResponse(message);
  }
  endpoint.holdPoll(res);
}
