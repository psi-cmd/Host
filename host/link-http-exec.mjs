import crypto from "node:crypto";
import { newConnectionId, rejectAllPending, settlePendingResult } from "./link-endpoint.mjs";

// HTTP long-poll execution protocol for interactive worlds that cannot hold a
// WebSocket (e.g. Wolfram). The remote registers, then repeatedly POSTs with
// its sessionId: each request may carry the previous result and is held until
// a command is queued or 15 s pass. An endpoint idle for 60 s is dropped.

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

export function readJsonRequest(req, maxBytes = 1024 * 1024) {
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

/** Build an HTTP-poll execution endpoint; `onIdle` runs when the remote stops polling. */
export function createHttpPollExecutionEndpoint({ name, language, onIdle }) {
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
      rejectAllPending(pending, error);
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
      const command = queue.shift();
      if (!waiting.res.writableEnded) sendJson(waiting.res, { sessionId: endpoint.sessionId, command });
    }
  };

  endpoint.resolveResult = (message) => settlePendingResult(pending, message);

  endpoint.holdPoll = (res) => {
    endpoint.touch();
    if (queue.length) {
      sendJson(res, { sessionId: endpoint.sessionId, command: queue.shift() });
      return;
    }
    const waiting = { res, timer: null };
    const timer = setTimeout(() => {
      if (!endpoint.waitingPolls.delete(waiting)) return;
      if (!res.writableEnded) sendJson(res, { sessionId: endpoint.sessionId, idle: true });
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
      endpoint.touch();
      flushPolls();
    });
  };

  return endpoint;
}

/**
 * Serve one HTTP execution request. `findSession(id)` looks up a live endpoint,
 * `register({ name, language })` creates and publishes a new one, and
 * `remove(endpoint)` retires it.
 */
export async function handleHttpExecutionRequest(req, res, { findSession, register, remove }) {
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

  let endpoint = message.sessionId ? findSession(String(message.sessionId)) : null;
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
    endpoint = register({ name, language });
    sendJson(res, { sessionId: endpoint.sessionId, registered: true });
    return;
  }

  if (message.close === true) {
    remove(endpoint);
    sendJson(res, { sessionId: endpoint.sessionId, closed: true });
    return;
  }
  if (message.result && typeof message.result === "object") endpoint.resolveResult(message.result);
  endpoint.holdPoll(res);
}
