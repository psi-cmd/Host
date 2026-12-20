import crypto from "node:crypto";
import { HostError } from "./errors.mjs";

export const DEFAULT_FRIDA_EVAL_TIMEOUT_MS = 5_000;
export const MAX_FRIDA_EVAL_TIMEOUT_MS = 30_000;
export const MAX_FRIDA_MESSAGE_LOG = 500;
export const MAX_FRIDA_INLINE_DATA_BYTES = 64 * 1024;

const sessions = new Map();
const fridaHandles = new WeakSet();
// The frida package carries a native binding that npm install may fail to
// fetch. It is imported on first use so a missing binding only disables
// host.frida instead of stopping Host from starting.
let fridaImpl = null;
let fridaModule = null;
async function loadFrida() {
  if (fridaImpl) return fridaImpl;
  fridaModule ??= import("frida").then((m) => m.default ?? m, (error) => {
    fridaModule = null;
    throw new HostError("HOST_FRIDA_UNAVAILABLE", `host.frida needs the frida npm package with its native binding. Run npm install in the Host repository (see docs/agent-setup/native.md#frida). ${error?.message || error}`, { cause: error });
  });
  return fridaModule;
}

function allocateFridaId() {
  return `f${crypto.randomBytes(4).toString("hex")}`;
}

function allocateScriptId() {
  return `j${crypto.randomBytes(4).toString("hex")}`;
}

function normalizeTimeoutMs(value) {
  const n = Number(value ?? DEFAULT_FRIDA_EVAL_TIMEOUT_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_FRIDA_EVAL_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_FRIDA_EVAL_TIMEOUT_MS);
}

function boolMember(target, name) {
  try {
    const value = target?.[name];
    return typeof value === "function" ? Boolean(value.call(target)) : Boolean(value);
  } catch {
    return false;
  }
}

function publicProcess(process) {
  return {
    pid: Number(process?.pid) || 0,
    name: String(process?.name || ""),
  };
}

function publicMessage(message, data) {
  const out = { message };
  if (data != null) {
    const bytes = Buffer.from(data);
    out.dataBytes = bytes.length;
    if (bytes.length <= MAX_FRIDA_INLINE_DATA_BYTES) out.dataBase64 = bytes.toString("base64");
    else out.dataTruncated = true;
  }
  return out;
}

function pushMessage(state, entry) {
  state.messages.push(entry);
  if (state.messages.length > MAX_FRIDA_MESSAGE_LOG) {
    state.messages.splice(0, state.messages.length - MAX_FRIDA_MESSAGE_LOG);
    state.truncated = true;
  }
}

function connectSignal(signal, handler) {
  if (!signal || typeof signal.connect !== "function") return () => {};
  signal.connect(handler);
  return () => {
    try {
      signal.disconnect?.(handler);
    } catch {
      // ignore signal teardown races
    }
  };
}

// Runs inside the target's Frida runtime (embedded with toString()), so it must
// stay self-contained. JSON alone turns an ArrayBuffer into {} and a typed
// array into an index-keyed object; bytes cross as { bytes, hex } instead.
// Values with their own toJSON (NativePointer, Int64, UInt64) are left to it.
export function encodeFridaEvalValue(value, maxBytes) {
  const seen = [];
  const visit = (item) => {
    if (item instanceof ArrayBuffer || ArrayBuffer.isView(item)) {
      const view = item instanceof ArrayBuffer ? new Uint8Array(item) : new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
      if (view.length > maxBytes) {
        throw new Error("Frida eval result holds " + view.length + " bytes; the inline limit is " + maxBytes + ". Read in smaller ranges.");
      }
      let hex = "";
      for (let i = 0; i < view.length; i++) hex += (view[i] < 16 ? "0" : "") + view[i].toString(16);
      return { bytes: view.length, hex };
    }
    if (item === null || typeof item !== "object" || typeof item.toJSON === "function") return item;
    if (seen.indexOf(item) !== -1) throw new Error("Frida eval result is cyclic.");
    seen.push(item);
    let out;
    if (Array.isArray(item)) out = item.map(visit);
    else {
      out = {};
      for (const key of Object.keys(item)) out[key] = visit(item[key]);
    }
    seen.pop();
    return out;
  };
  return visit(value);
}

function evalWrapper(source, token) {
  return `
(async () => {
  try {
    const __hostEncode = ${encodeFridaEvalValue.toString()};
    const __hostValue = await (async () => {
${String(source)}
    })();
    send({ __hostFridaEval: ${JSON.stringify(token)}, ok: true, value: __hostValue === undefined ? null : __hostEncode(__hostValue, ${MAX_FRIDA_INLINE_DATA_BYTES}) });
  } catch (__hostError) {
    send({
      __hostFridaEval: ${JSON.stringify(token)},
      ok: false,
      error: String(__hostError && (__hostError.stack || __hostError.message) || __hostError),
    });
  }
})();
`;
}

function modulePrelude(name) {
  return `const module = Process.getModuleByName(${JSON.stringify(String(name))});\n`;
}

// An explicit control endpoint selects the Frida device another owner already
// exposes (for example a capability backend that reports its control address),
// so scripts run in that owner's agent. Naming one never falls back to local
// injection: a second agent in the same process is what the endpoint avoids.
function controlEndpoint(options) {
  if (options == null) return null;
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new Error("host.frida options must be an object such as { address: '127.0.0.1:PORT' }.");
  }
  if (!("address" in options)) {
    if ("token" in options) throw new Error("host.frida token requires an address.");
    return null;
  }
  const address = typeof options.address === "string" ? options.address.trim() : "";
  if (!/^[^\s:]+:\d{1,5}$/.test(address) || Number(address.slice(address.lastIndexOf(":") + 1)) > 65535) {
    throw new Error("host.frida address must be 'HOST:PORT' naming an existing Frida control endpoint; local injection is not used as a fallback.");
  }
  if (options.token != null && typeof options.token !== "string") throw new Error("host.frida token must be a string.");
  return { address, token: options.token ?? null };
}

async function fridaDevice(endpoint) {
  const frida = await loadFrida();
  if (!endpoint) return frida.getLocalDevice();
  try {
    return await frida.getDeviceManager().addRemoteDevice(endpoint.address, endpoint.token == null ? {} : { token: endpoint.token });
  } catch (error) {
    throw new Error(`Frida control endpoint ${endpoint.address} is not reachable: ${error?.message || error}`);
  }
}

class HostFridaSession {
  constructor({ id, device, session, process, address = null }) {
    this.id = id;
    this.address = address;
    this.device = device;
    this.session = session;
    this.pid = Number(process.pid);
    this.processName = String(process.name || "");
    this.closed = false;
    this.closeReason = "";
    this.scripts = new Map();
    this.disconnectDetached = connectSignal(session.detached, (reason) => {
      this.closed = true;
      this.closeReason = String(reason || "detached");
      sessions.delete(this.id);
    });
  }

  async eval(source, opts = {}) {
    if (this.closed || boolMember(this.session, "isDetached")) {
      throw new Error(`Frida session ${this.id} is detached${this.closeReason ? `: ${this.closeReason}` : ""}.`);
    }
    const text = String(source ?? "");
    if (!text.trim()) throw new Error("Frida eval requires non-empty injected JavaScript.");
    const timeoutMs = normalizeTimeoutMs(opts.timeoutMs);
    const token = crypto.randomUUID();
    const script = await this.session.createScript(evalWrapper(text, token), opts.scriptOptions ?? {});
    const messages = [];
    let resolveOutcome;
    const outcome = new Promise((resolve) => {
      resolveOutcome = resolve;
    });
    const onMessage = (message, data) => {
      const payload = message?.type === "send" ? message.payload : null;
      if (payload?.__hostFridaEval === token) {
        resolveOutcome(payload);
        return;
      }
      messages.push(publicMessage(message, data));
    };
    const disconnect = connectSignal(script.message, onMessage);
    let timer;
    try {
      await script.load();
      const result = await Promise.race([
        outcome,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Frida eval timed out after ${timeoutMs}ms.`)), timeoutMs);
        }),
      ]);
      if (!result.ok) throw new Error(`Frida eval failed: ${result.error || "unknown injected error"}`);
      return { value: result.value ?? null, messages };
    } finally {
      clearTimeout(timer);
      disconnect();
      try {
        if (!boolMember(script, "isDestroyed")) await script.unload();
      } catch {
        // target may have detached while the eval was finishing
      }
    }
  }

  async loadScript(source, opts = {}) {
    if (this.closed || boolMember(this.session, "isDetached")) {
      throw new Error(`Frida session ${this.id} is detached${this.closeReason ? `: ${this.closeReason}` : ""}.`);
    }
    const text = String(source ?? "");
    if (!text.trim()) throw new Error("Frida script requires non-empty injected JavaScript.");
    const script = await this.session.createScript(text, opts.scriptOptions ?? {});
    const scriptId = allocateScriptId();
    const state = { messages: [], truncated: false, closed: false };
    const onMessage = (message, data) => pushMessage(state, publicMessage(message, data));
    const disconnectMessage = connectSignal(script.message, onMessage);
    const disconnectDestroyed = connectSignal(script.destroyed, () => {
      state.closed = true;
      this.scripts.delete(scriptId);
    });
    try {
      await script.load();
    } catch (error) {
      disconnectMessage();
      disconnectDestroyed();
      throw error;
    }
    const handle = createScriptHandle(this, scriptId, script, state, disconnectMessage, disconnectDestroyed);
    this.scripts.set(scriptId, handle);
    return handle;
  }

  module(name) {
    const moduleName = String(name ?? "").trim();
    if (!moduleName) throw new Error("Frida module() requires a module name.");
    return createModuleHandle(this, moduleName);
  }

  async close(reason = "handle close") {
    if (this.closed) return { id: this.id, closed: true };
    this.closed = true;
    this.closeReason = reason;
    sessions.delete(this.id);
    this.disconnectDetached?.();
    const scripts = [...this.scripts.values()];
    this.scripts.clear();
    await Promise.all(scripts.map((handle) => handle.close().catch(() => {})));
    try {
      if (!boolMember(this.session, "isDetached")) await this.session.detach();
    } catch {
      // detach is idempotent from Host's point of view
    }
    return { id: this.id, closed: true };
  }
}

function createScriptHandle(owner, scriptId, script, state, disconnectMessage, disconnectDestroyed) {
  const handle = {
    id: owner.id,
    scriptId,
    get pid() {
      return owner.pid;
    },
    get processName() {
      return owner.processName;
    },
    get closed() {
      return state.closed || owner.closed || boolMember(script, "isDestroyed");
    },
    get exports() {
      return script.exports;
    },
    get messages() {
      return state.messages.slice();
    },
    read() {
      const messages = state.messages;
      const truncated = state.truncated;
      state.messages = [];
      state.truncated = false;
      return { messages, truncated };
    },
    post(message, data) {
      if (state.closed) throw new Error(`Frida script ${scriptId} is closed.`);
      return script.post(message, data);
    },
    async close() {
      if (state.closed) return { id: scriptId, closed: true };
      state.closed = true;
      owner.scripts.delete(scriptId);
      disconnectMessage();
      disconnectDestroyed();
      try {
        if (!boolMember(script, "isDestroyed")) await script.unload();
      } catch {
        // target/session may already be detached
      }
      return { id: scriptId, closed: true };
    },
  };
  fridaHandles.add(handle);
  return handle;
}

function createModuleHandle(owner, name) {
  const handle = {
    id: owner.id,
    name,
    get pid() {
      return owner.pid;
    },
    get processName() {
      return owner.processName;
    },
    eval(source, opts = {}) {
      return owner.eval(`${modulePrelude(name)}${String(source ?? "")}`, opts);
    },
    script(source, opts = {}) {
      return owner.loadScript(`${modulePrelude(name)}${String(source ?? "")}`, opts);
    },
    async info(opts = {}) {
      const result = await owner.eval(
        `${modulePrelude(name)}return { name: module.name, base: module.base.toString(), size: module.size, path: module.path };`,
        opts,
      );
      return result.value;
    },
    close() {
      return owner.close("module handle close");
    },
  };
  fridaHandles.add(handle);
  return handle;
}

function createSessionHandle(owner) {
  const handle = {
    id: owner.id,
    pid: owner.pid,
    processName: owner.processName,
    address: owner.address,
    get closed() {
      return owner.closed || boolMember(owner.session, "isDetached");
    },
    eval(source, opts = {}) {
      return owner.eval(source, opts);
    },
    script(source, opts = {}) {
      return owner.loadScript(source, opts);
    },
    module(name) {
      return owner.module(name);
    },
    close() {
      return owner.close("handle close");
    },
  };
  fridaHandles.add(handle);
  return handle;
}

async function resolveTarget(device, target) {
  const bag = target && typeof target === "object" && !Array.isArray(target) ? target : null;
  const raw = bag ? bag.pid ?? bag.process ?? bag.name : target;
  if (raw == null || String(raw).trim() === "") throw new Error("host.frida.attach requires a pid or exact process name.");
  const numeric = typeof raw === "number" ? raw : /^\d+$/.test(String(raw).trim()) ? Number(raw) : null;
  if (numeric != null) {
    if (!Number.isInteger(numeric) || numeric <= 0) throw new Error("host.frida.attach pid must be a positive integer.");
    return { pid: numeric, name: bag?.name ? String(bag.name) : "" };
  }
  const name = String(raw).trim();
  const processes = await device.enumerateProcesses();
  const matches = processes.filter((process) => String(process.name || "").toLowerCase() === name.toLowerCase());
  if (matches.length === 0) throw new Error(`No local process matched ${JSON.stringify(name)}.`);
  if (matches.length > 1) {
    throw new Error(
      `Process name ${JSON.stringify(name)} matched multiple pids (${matches.map((process) => process.pid).join(", ")}); pass a pid.`,
    );
  }
  return publicProcess(matches[0]);
}

export function isHostFridaHandle(value) {
  return fridaHandles.has(value);
}

export function hostFridaSessionCount() {
  return sessions.size;
}

export function setHostFridaForTest(value) {
  fridaImpl = value || null;
}

export async function listHostFridaProcesses(options) {
  const endpoint = controlEndpoint(options);
  const device = await fridaDevice(endpoint);
  let processes;
  try {
    processes = await device.enumerateProcesses();
  } catch (error) {
    if (!endpoint) throw error;
    throw new Error(`Frida control endpoint ${endpoint.address} is not reachable: ${error?.message || error}`);
  }
  return processes.map(publicProcess).sort((a, b) => a.pid - b.pid);
}

export async function attachHostFrida(target, options) {
  const endpoint = controlEndpoint(options);
  const device = await fridaDevice(endpoint);
  let process, session;
  try {
    process = await resolveTarget(device, target);
    session = await device.attach(process.pid);
  } catch (error) {
    if (!endpoint) throw error;
    throw new Error(`Frida control endpoint ${endpoint.address}: ${error?.message || error}`);
  }
  const owner = new HostFridaSession({ id: allocateFridaId(), device, session, process, address: endpoint?.address ?? null });
  sessions.set(owner.id, owner);
  return createSessionHandle(owner);
}

export async function closeHostFridaSession(id) {
  const owner = sessions.get(String(id));
  if (!owner) return { id: String(id), closed: true };
  return owner.close("runtime close");
}

export async function closeAllHostFridaSessions() {
  const open = [...sessions.values()];
  sessions.clear();
  await Promise.all(open.map((owner) => owner.close("runtime shutdown").catch(() => {})));
}
