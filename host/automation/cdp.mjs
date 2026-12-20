import { HostError } from "../errors.mjs";
import crypto from "node:crypto";
import { createCdpHumanizer } from "./humanizer.mjs";

export const DEFAULT_CDP_PORT = Number(process.env.CDP_PORT ?? 9222);
export const DEFAULT_CDP_HTTP_TIMEOUT_MS = Number(process.env.CDP_HTTP_TIMEOUT_MS ?? 3000);
export const DEFAULT_CDP_REQUEST_TIMEOUT_MS = Number(process.env.CDP_REQUEST_TIMEOUT_MS ?? 15_000);
const MAX_EVENT_LOG = 200;

const sessions = new Map();
const cdpHandles = new WeakSet();

export function isHostCdpHandle(value) {
  return cdpHandles.has(value);
}

function allocateCdpId() {
  return `d${crypto.randomBytes(4).toString("hex")}`;
}

function resolveHttpUrl(opts = {}) {
  if (opts.httpUrl != null && String(opts.httpUrl).trim()) {
    return String(opts.httpUrl).trim().replace(/\/+$/, "");
  }
  const port = Number(opts.port ?? DEFAULT_CDP_PORT);
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error("host.cdp port must be a positive number.");
  }
  return `http://127.0.0.1:${Math.floor(port)}`;
}

async function fetchJson(url, { timeoutMs = DEFAULT_CDP_HTTP_TIMEOUT_MS, method = "GET" } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method, signal: controller.signal });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return await response.json();
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(`CDP HTTP timed out after ${timeoutMs}ms: ${url}`);
    // Nothing listens on the port: no browser was started with remote debugging.
    if (error instanceof TypeError && /fetch failed/i.test(error.message)) {
      const origin = new URL(url).origin;
      throw new HostError("HOST_CDP_UNAVAILABLE", `No browser is listening for DevTools at ${origin}. Start Chrome or Edge with --remote-debugging-port and its own --user-data-dir (see docs/agent-setup/cdp.md). To launch an installed Chrome directly, use host.browser.launch({ engine: "chrome" }).`, { cause: error, details: { url: origin } });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function rewriteWsUrl(webSocketDebuggerUrl, httpUrl) {
  if (!webSocketDebuggerUrl) throw new Error("Selected target has no webSocketDebuggerUrl.");
  const wsUrl = new URL(webSocketDebuggerUrl);
  const baseUrl = new URL(httpUrl);
  wsUrl.protocol = baseUrl.protocol === "https:" ? "wss:" : "ws:";
  wsUrl.hostname = baseUrl.hostname;
  wsUrl.port = baseUrl.port;
  return wsUrl.href;
}

function publicTarget(target, index) {
  return {
    index,
    id: target.id || target.targetId || "",
    type: target.type || "",
    title: target.title || "",
    url: target.url || "",
  };
}

function matchTarget(targets, opts = {}) {
  const pageId = opts.pageId ?? opts.id;
  if (pageId != null && String(pageId).trim() !== "") {
    const want = String(pageId);
    const found = targets.find((target) => target.id === want || target.targetId === want);
    if (!found) throw new Error(`No CDP target matched id ${JSON.stringify(want)}`);
    return found;
  }
  let pool = targets;
  if (opts.type != null && String(opts.type).trim() !== "") {
    const type = String(opts.type);
    pool = targets.filter((target) => target.type === type);
  }
  const urlText = opts.url != null ? String(opts.url).trim() : "";
  if (urlText) {
    pool = pool.filter((target) => String(target.url || "").includes(urlText));
  }
  if (opts.index != null && opts.index !== "") {
    const index = Number(opts.index);
    if (!Number.isInteger(index) || index < 0) {
      throw new Error("host.cdp.attach index must be a non-negative integer.");
    }
    const found = pool[index];
    if (!found) throw new Error(`No CDP target at index ${index}`);
    return found;
  }
  if (urlText) {
    if (pool.length === 0) {
      throw new Error(`No CDP target matched url ${JSON.stringify(urlText)}`);
    }
    if (pool.length > 1) {
      throw new Error(
        `host.cdp.attach url ${JSON.stringify(urlText)} matched ${pool.length} targets; pass pageId or index`,
      );
    }
    return pool[0];
  }
  throw new Error(SELECTOR_REQUIRED);
}

export async function listHostCdpTargets(opts = {}) {
  const httpUrl = resolveHttpUrl(opts);
  const targets = await fetchJson(`${httpUrl}/json/list`);
  if (!Array.isArray(targets)) throw new Error("Unexpected /json/list response (not an array).");
  return targets.map((target, index) => publicTarget(target, index));
}

class HostCdpSession {
  constructor({ id, httpUrl, target, wsUrl }) {
    this.id = id;
    this.httpUrl = httpUrl;
    this.targetId = target.id || target.targetId || "";
    this.type = target.type || "";
    this.title = target.title || "";
    this.url = target.url || "";
    this.wsUrl = wsUrl;
    this.closed = false;
    this.closeReason = "";
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.eventLog = [];
    this.eventTruncated = false;
    this.ws = null;
    this.ready = this.connect();
  }

  connect() {
    const WebSocketImpl = globalThis.WebSocket;
    if (typeof WebSocketImpl !== "function") {
      return Promise.reject(new Error("WebSocket is not available in this Node runtime."));
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocketImpl(this.wsUrl);
      this.ws = ws;
      let opened = false;
      ws.addEventListener("open", () => {
        opened = true;
        resolve();
      });
      ws.addEventListener("message", (event) => this.handleMessage(event.data));
      ws.addEventListener("error", () => {
        if (!opened) reject(new Error(`CDP WebSocket error for ${this.wsUrl}`));
      });
      ws.addEventListener("close", () => {
        this.handleClose("websocket closed");
        if (!opened) reject(new Error(`CDP WebSocket closed before open: ${this.wsUrl}`));
      });
    });
  }

  handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (message.id != null) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        const err = new Error(message.error.message || `CDP error ${message.error.code ?? ""}`.trim());
        err.code = message.error.code;
        err.data = message.error.data;
        pending.reject(err);
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (message.method) this.emit(message.method, message.params ?? {});
  }

  emit(method, params) {
    const entry = { method, params };
    this.eventLog.push(entry);
    if (this.eventLog.length > MAX_EVENT_LOG) {
      this.eventLog = this.eventLog.slice(this.eventLog.length - MAX_EVENT_LOG);
      this.eventTruncated = true;
    }
    for (const name of [method, "*"]) {
      const set = this.listeners.get(name);
      if (!set) continue;
      for (const handler of set) {
        try {
          handler(params, method);
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  send(method, params = {}, { timeoutMs } = {}) {
    if (!method || typeof method !== "string") throw new Error("CDP send requires a method string.");
    if (this.closed || !this.ws) return Promise.reject(new Error(`CDP session ${this.id} is closed.`));
    const id = this.nextId++;
    const effectiveTimeout = Number(timeoutMs ?? DEFAULT_CDP_REQUEST_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${effectiveTimeout}ms`));
      }, Number.isFinite(effectiveTimeout) && effectiveTimeout > 0 ? effectiveTimeout : DEFAULT_CDP_REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params: params && typeof params === "object" ? params : {} }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  on(method, handler) {
    const name = String(method || "").trim();
    if (!name || typeof handler !== "function") throw new Error("CDP on() requires a method and function.");
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(handler);
    return () => this.off(name, handler);
  }

  off(method, handler) {
    const set = this.listeners.get(String(method || "").trim());
    if (!set) return;
    set.delete(handler);
  }

  readEvents() {
    const events = this.eventLog;
    const truncated = this.eventTruncated;
    this.eventLog = [];
    this.eventTruncated = false;
    return { events, truncated };
  }

  handleClose(reason) {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason || "closed";
    for (const pending of this.pending.values()) {
      pending.reject(new Error(`CDP session closed: ${this.closeReason}`));
    }
    this.pending.clear();
    sessions.delete(this.id);
  }

  async close(reason = "closed") {
    if (this.closed) return { id: this.id, closed: true };
    this.handleClose(reason);
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    return { id: this.id, closed: true };
  }
}

function createCdpHandle(session) {
  const send = createCdpHumanizer(session.send.bind(session));
  const handle = {
    id: session.id,
    get targetId() {
      return session.targetId;
    },
    get type() {
      return session.type;
    },
    get title() {
      return session.title;
    },
    get url() {
      return session.url;
    },
    get closed() {
      return session.closed;
    },
    get events() {
      return session.eventLog;
    },
    readEvents() {
      return session.readEvents();
    },
    on(method, handler) {
      return session.on(method, handler);
    },
    off(method, handler) {
      session.off(method, handler);
    },
    async send(method, params = {}, opts = {}) {
      return send(method, params, opts);
    },
    async eval(expression, params = {}, opts = {}) {
      return session.send(
        "Runtime.evaluate",
        { expression: String(expression), awaitPromise: true, returnByValue: true, ...params },
        opts,
      );
    },
    async close() {
      return session.close("handle close");
    },
  };
  cdpHandles.add(handle);
  return handle;
}

const SELECTOR_REQUIRED = "host.cdp.attach requires index, pageId, or url.";

function hasTargetSelector(opts) {
  if (!opts || typeof opts !== "object") return false;
  const filled = (value) => value != null && String(value).trim() !== "";
  return filled(opts.pageId ?? opts.id) || filled(opts.url) || filled(opts.index);
}

export async function attachHostCdp(opts = {}) {
  // Checked before contacting the browser, so the answer does not depend on
  // whether one is listening.
  if (!hasTargetSelector(opts)) throw new Error(SELECTOR_REQUIRED);
  const httpUrl = resolveHttpUrl(opts);
  const targets = await fetchJson(`${httpUrl}/json/list`);
  if (!Array.isArray(targets)) throw new Error("Unexpected /json/list response (not an array).");
  const target = matchTarget(targets, opts);
  const wsUrl = rewriteWsUrl(target.webSocketDebuggerUrl, httpUrl);
  const session = new HostCdpSession({ id: allocateCdpId(), httpUrl, target, wsUrl });
  sessions.set(session.id, session);
  try {
    await session.ready;
  } catch (error) {
    sessions.delete(session.id);
    throw error;
  }
  return createCdpHandle(session);
}

export async function openHostCdpPage(url, opts = {}) {
  const httpUrl = resolveHttpUrl(opts);
  const targetUrl = url == null || String(url).trim() === "" ? "about:blank" : String(url);
  const endpoint = `${httpUrl}/json/new?${encodeURIComponent(targetUrl)}`;
  let created;
  try {
    created = await fetchJson(endpoint, { method: "PUT" });
  } catch {
    created = await fetchJson(endpoint, { method: "GET" });
  }
  const pageId = created?.id || created?.targetId;
  if (!pageId) throw new Error("CDP /json/new did not return a target id.");
  return attachHostCdp({ ...opts, httpUrl, pageId });
}

export async function closeHostCdpSession(id) {
  const session = sessions.get(String(id));
  if (!session) return { id: String(id), closed: true };
  return session.close("runtime close");
}

export async function closeAllHostCdpSessions() {
  const open = [...sessions.values()];
  sessions.clear();
  await Promise.all(open.map((session) => session.close("runtime shutdown").catch(() => {})));
}
