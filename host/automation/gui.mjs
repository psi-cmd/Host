import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { types } from "node:util";
import { fileURLToPath } from "node:url";
import { HostError } from "../errors.mjs";

export const DEFAULT_GUI_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_GUI_REQUEST_TIMEOUT_MS = 30_000;
export const MAX_GUI_WORKER_STDERR_CHARS = 20_000;

const WORKER_DIR = fileURLToPath(new URL("./gui-worker/", import.meta.url));
const WORKER_PATH = path.join(WORKER_DIR, "worker.mjs");

let workerClient = null;
let requestForTest = null;

export class HostGuiTargetError extends HostError {
  constructor(message, { code = "error", data = null } = {}) {
    super(`GUI_${String(code).replace(/^gui_/i, "").toUpperCase()}`, message);
    this.name = "HostGuiTargetError";
    this.data = data;
    this.matches = Array.isArray(data?.matches) ? data.matches : [];
  }
}

function normalizeTimeoutMs(value) {
  const number = Number(value ?? DEFAULT_GUI_REQUEST_TIMEOUT_MS);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_GUI_REQUEST_TIMEOUT_MS;
  return Math.min(Math.floor(number), MAX_GUI_REQUEST_TIMEOUT_MS);
}

function bunCandidates() {
  const candidates = [];
  for (const value of [process.env.HOST_BUN_BIN, process.env.BUN_BIN]) {
    if (value && String(value).trim()) candidates.push(String(value).trim());
  }
  if (process.platform === "win32") {
    candidates.push(path.join(os.homedir(), ".bun", "bin", "bun.exe"));
  } else {
    candidates.push(path.join(os.homedir(), ".bun", "bin", "bun"));
  }
  candidates.push("bun");
  return [...new Set(candidates)];
}

export function resolveHostGuiBun() {
  for (const candidate of bunCandidates()) {
    if (candidate === "bun" || fs.existsSync(candidate)) return candidate;
  }
  return "bun";
}

export function missingGuiPackage() {
  return ["umbriel", "@bun-win32/user32"].find(name =>
    !fs.existsSync(path.join(WORKER_DIR, "node_modules", name, "package.json")));
}

export function encodeRpc(value) {
  if (types.isRegExp(value)) {
    return { __hostRegExp: { source: value.source, flags: value.flags } };
  }
  if (typeof value === "bigint") return { __hostBigInt: value.toString() };
  if (Array.isArray(value)) return value.map(encodeRpc);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = encodeRpc(item);
    return out;
  }
  return value;
}

function workerError(payload) {
  const message = payload?.message || "GUI worker request failed.";
  return new HostGuiTargetError(message, { code: payload?.code || "worker_error", data: payload?.data ?? null });
}

class HostGuiWorkerClient {
  constructor() {
    this.child = null;
    this.pending = new Map();
    this.stderr = "";
    this.closed = false;
    this.start();
  }

  start() {
    if (process.platform !== "win32") {
      throw new HostError("HOST_GUI_UNAVAILABLE", "host.gui and host.desktop require Windows (see docs/agent-setup/gui.md).");
    }
    const missing = missingGuiPackage();
    if (missing) throw new HostError("HOST_GUI_UNAVAILABLE", `Missing ${missing}. Run bun install in ${WORKER_DIR} (see docs/agent-setup/gui.md).`);
    const bun = resolveHostGuiBun();
    const child = spawn(bun, [WORKER_PATH], {
      cwd: WORKER_DIR,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.onLine(line));
    child.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
      if (this.stderr.length > MAX_GUI_WORKER_STDERR_CHARS) {
        this.stderr = this.stderr.slice(this.stderr.length - MAX_GUI_WORKER_STDERR_CHARS);
      }
    });
    child.on("error", (error) => {
      if (child.pid == null) {
        this.closed = true;
        if (workerClient === this) workerClient = null;
        this.failAll(new HostError("HOST_GUI_UNAVAILABLE", `Could not start Bun (${bun}). Install Bun or set HOST_BUN_BIN (see docs/agent-setup/gui.md). ${error.message}`, { cause: error }));
      } else {
        this.failAll(error);
      }
    });
    child.on("exit", (code, signal) => {
      if (!this.closed) {
        const suffix = this.stderr.trim() ? `\n${this.stderr.trim()}` : "";
        this.failAll(new Error(`Host GUI worker exited with code ${code ?? "null"}${signal ? ` signal ${signal}` : ""}.${suffix}`));
      }
      if (workerClient === this) workerClient = null;
    });
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(String(line));
    } catch {
      return;
    }
    const slot = this.pending.get(String(message.id));
    if (!slot) return;
    this.pending.delete(String(message.id));
    clearTimeout(slot.timer);
    if (message.ok) slot.resolve(message.value ?? null);
    else slot.reject(workerError(message.error));
  }

  failAll(error) {
    for (const slot of this.pending.values()) {
      clearTimeout(slot.timer);
      slot.reject(error);
    }
    this.pending.clear();
  }

  request(op, args = {}, opts = {}) {
    if (this.closed || !this.child || this.child.killed) {
      return Promise.reject(new Error("Host GUI worker is closed."));
    }
    const id = crypto.randomUUID();
    const timeoutMs = normalizeTimeoutMs(opts.timeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`host.gui ${op} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = `${JSON.stringify({ id, op, args: encodeRpc(args) })}\n`;
      this.child.stdin.write(payload, (error) => {
        if (!error) return;
        const slot = this.pending.get(id);
        if (!slot) return;
        this.pending.delete(id);
        clearTimeout(slot.timer);
        slot.reject(error);
      });
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("Host GUI worker closed."));
    try {
      this.child?.stdin.end();
    } catch {
      // already gone
    }
    if (this.child && !this.child.killed) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { this.child.kill(); } catch {}
          resolve();
        }, 500);
        this.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

function ensureWorker() {
  if (!workerClient || workerClient.closed || workerClient.child?.killed) workerClient = new HostGuiWorkerClient();
  return workerClient;
}

export function setHostGuiRequestForTest(fn) {
  requestForTest = typeof fn === "function" ? fn : null;
}

export async function requestHostGui(op, args = {}, opts = {}) {
  if (requestForTest) return await requestForTest(op, args, opts);
  return await ensureWorker().request(op, args, opts);
}

export async function closeHostGuiWorker() {
  const current = workerClient;
  workerClient = null;
  if (current) await current.close();
}

function cloneSelector(selector) {
  if (selector == null) return {};
  if (typeof selector !== "object" || Array.isArray(selector)) {
    throw new Error("host.gui window selector must be an object.");
  }
  return { ...selector };
}

function processSelector(target) {
  if (typeof target === "number" || typeof target === "bigint") return { pid: Number(target) };
  if (typeof target === "string" || types.isRegExp(target)) return target;
  if (target && typeof target === "object" && !Array.isArray(target)) return { ...target };
  throw new Error("host.gui.process requires a pid, executable name/pattern, or process selector object.");
}

function windowQuery(selector) {
  return { levels: [{ selector: cloneSelector(selector) }] };
}

function descendantQuery(query, selector) {
  return { levels: [...query.levels, { selector: cloneSelector(selector) }] };
}

function exactHwndSelector(hWnd) {
  if (typeof hWnd === "bigint") return { hWnd: `0x${hWnd.toString(16)}` };
  if (typeof hWnd === "number") return { hWnd: `0x${BigInt(Math.trunc(hWnd)).toString(16)}` };
  const text = String(hWnd ?? "").trim();
  if (!text) throw new Error("host.gui.fromHwnd requires a non-empty HWND.");
  return { hWnd: text };
}

function captureFromWorker(value) {
  if (!value || typeof value !== "object") return value;
  return value;
}

class HostGuiElement {
  constructor(windowTarget, selector) {
    this.hostType = "host.gui.element";
    this.windowTarget = windowTarget;
    this.selector = cloneSelector(selector);
  }

  async matches(opts = {}) {
    const value = await requestHostGui("uia.elementMatches", { query: this.windowTarget.query, selector: this.selector }, opts);
    return value.matches || [];
  }

  async info(opts = {}) {
    const value = await requestHostGui("uia.inspectElement", {
      query: this.windowTarget.query,
      selector: this.selector,
      options: { maxDepth: 0, maxNodes: 1 },
    }, opts);
    return value.element;
  }

  async inspect(options = {}, opts = {}) {
    return await requestHostGui("uia.inspectElement", {
      query: this.windowTarget.query,
      selector: this.selector,
      options,
    }, opts);
  }

  async invoke(opts = {}) {
    return await requestHostGui("uia.action", { query: this.windowTarget.query, selector: this.selector, action: "invoke" }, opts);
  }

  async setValue(value, opts = {}) {
    return await requestHostGui("uia.action", { query: this.windowTarget.query, selector: this.selector, action: "setValue", value }, opts);
  }

  async toggle(opts = {}) {
    return await requestHostGui("uia.action", { query: this.windowTarget.query, selector: this.selector, action: "toggle" }, opts);
  }

  async select(opts = {}) {
    return await requestHostGui("uia.action", { query: this.windowTarget.query, selector: this.selector, action: "select" }, opts);
  }

  async focus(opts = {}) {
    return await requestHostGui("uia.action", { query: this.windowTarget.query, selector: this.selector, action: "focus" }, opts);
  }

  toJSON() {
    return { type: "host.gui.element", window: this.windowTarget.query, selector: this.selector };
  }
}

export class HostGuiWindow {
  constructor(query) {
    this.hostType = "host.gui.window";
    this.query = query;
  }

  window(selector) {
    return new HostGuiWindow(descendantQuery(this.query, selector));
  }

  ui(selector) {
    return new HostGuiElement(this, selector);
  }

  async matches(opts = {}) {
    return await requestHostGui("window.matches", { query: this.query }, opts);
  }

  async current(opts = {}) {
    return await requestHostGui("window.current", { query: this.query }, opts);
  }

  async info(opts = {}) {
    return await this.current(opts);
  }

  async nativeTree(options = {}, opts = {}) {
    return await requestHostGui("window.nativeTree", { query: this.query, maxDepth: options.maxDepth }, opts);
  }

  async capture(options = {}, opts = {}) {
    return captureFromWorker(await requestHostGui("window.capture", {
      query: this.query,
      via: options.via,
      timeoutMs: options.timeoutMs,
    }, opts));
  }

  async activate(opts = {}) {
    return await requestHostGui("window.activate", { query: this.query }, opts);
  }

  get uia() {
    return Object.freeze({
      inspect: async (options = {}, opts = {}) => await requestHostGui("uia.inspectWindow", { query: this.query, options }, opts),
    });
  }

  get post() {
    return Object.freeze({
      click: async (point, opts = {}) => await requestHostGui("window.postClick", {
        query: this.query,
        point,
        button: opts.button || "left",
      }, opts),
      wheel: async (point, notches, opts = {}) => await requestHostGui("window.postWheel", {
        query: this.query,
        point,
        notches,
      }, opts),
      key: async (key, opts = {}) => await requestHostGui("window.postKey", { query: this.query, key }, opts),
      text: async (text, opts = {}) => await requestHostGui("window.postText", { query: this.query, text }, opts),
    });
  }

  get physical() {
    return Object.freeze({
      click: async (point, opts = {}) => await requestHostGui("window.physicalClick", { query: this.query, point }, opts),
      key: async (combo, opts = {}) => await requestHostGui("window.physicalKey", { query: this.query, combo }, opts),
      type: async (text, opts = {}) => await requestHostGui("window.physicalType", { query: this.query, text }, opts),
      drag: async (from, to, opts = {}) => await requestHostGui("window.physicalDrag", { query: this.query, from, to }, opts),
      wheel: async (point, notches, opts = {}) => await requestHostGui("window.physicalWheel", { query: this.query, point, notches, horizontal: opts.horizontal ?? false }, opts),
    });
  }

  get raw() {
    return Object.freeze({
      postMessage: async (message, wParam = 0, lParam = 0, opts = {}) => await requestHostGui("window.rawPostMessage", {
        query: this.query,
        message,
        wParam,
        lParam,
      }, opts),
    });
  }

  toJSON() {
    return { type: "host.gui.window", query: this.query };
  }
}

class HostGuiProcess {
  constructor(target) {
    this.hostType = "host.gui.process";
    this.target = processSelector(target);
  }

  window(selector = {}) {
    return new HostGuiWindow(windowQuery({ ...cloneSelector(selector), process: this.target }));
  }

  async windows(selector = {}, opts = {}) {
    return await this.window(selector).matches(opts);
  }

  toJSON() {
    return { type: "host.gui.process", target: this.target };
  }
}

export function createHostGuiApi() {
  return Object.freeze({
    process(target) {
      return new HostGuiProcess(target);
    },
    window(selector = {}) {
      return new HostGuiWindow(windowQuery(selector));
    },
    async windows(selector = {}, opts = {}) {
      return await new HostGuiWindow(windowQuery(selector)).matches(opts);
    },
    fromHwnd(hWnd) {
      return new HostGuiWindow(windowQuery(exactHwndSelector(hWnd)));
    },
    async status(opts = {}) {
      return await requestHostGui("worker.status", {}, opts);
    },
  });
}
