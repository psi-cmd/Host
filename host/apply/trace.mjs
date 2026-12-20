import { AsyncLocalStorage } from "node:async_hooks";
import util from "node:util";
import { applyContext } from "./gate.mjs";

const currentSpan = new AsyncLocalStorage();

export function captureCallProgress() {
  return applyContext.getStore()?.applyGate?.trace?.captureProgress();
}

// Bind only the span, not the surrounding async context. A provider may keep
// the callback after settlement, so release both the event and its trace.
function createReporter(event, changed) {
  const report = fields => {
    if (!event) return;
    if (typeof fields === "string") {
      // Text temporarily replaces the display, leaving the counter intact.
      const text = fields.slice(0, 160).replace(/[\s\x00-\x1f\x7f-\x9f]+/gu, " ").trim().toWellFormed();
      if ((event.progress?.text ?? "") === text) return;
      if (text) (event.progress ??= {}).text = text;
      else delete event.progress.text;
      changed(event);
      return;
    }
    const update = {};
    for (const key of ["done", "total", "pending", "phase", "unit", "op"]) {
      const value = fields?.[key];
      if (typeof value === "string") update[key] = value.slice(0, 80);
      else if (Number.isFinite(value)) update[key] = value;
    }
    event.progress = update;
    changed(event);
  };
  report.update = (delta = 1) => {
    if (typeof delta === "string") return report(delta);
    if (!event || !Number.isFinite(delta) || delta === 0) return;
    const progress = event.progress ??= {};
    const done = (Number(progress.done) || 0) + delta;
    if (!Number.isFinite(done)) return;
    delete progress.text;
    progress.done = done;
    if (Number.isFinite(progress.pending)) progress.pending = Math.max(0, progress.pending - delta);
    changed(event);
  };
  return {
    report: Object.freeze(report),
    close() { event = changed = null; },
  };
}

const DEFAULT_STRING_LIMIT = 256;
const DEFAULT_TRACE_LIMIT = 12_000;
const MAX_ARRAY_ITEMS = 8;
const MAX_OBJECT_KEYS = 10;
const MAX_DEPTH = 3;

function isPromiseLike(value) {
  return value != null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
}

function scalarText(value, stringLimit) {
  if (typeof value === "string") {
    return value.length > stringLimit ? `<string ${value.length} chars>` : JSON.stringify(value);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") return `<function${value.name ? ` ${value.name}` : ""}>`;
  return null;
}

export function summarizeTraceValue(value, { stringLimit = DEFAULT_STRING_LIMIT } = {}, depth = 0, seen = new WeakSet()) {
  const scalar = scalarText(value, stringLimit);
  if (scalar != null) return scalar;
  if (value instanceof Error) {
    const message = String(value.message || "");
    return `<${value.name || "Error"}${message ? `: ${message.length > stringLimit ? `<string ${message.length} chars>` : message}` : ""}>`;
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = Number(value.byteLength ?? value.length ?? 0);
    return `<${value.constructor?.name || "TypedArray"} ${bytes} bytes>`;
  }
  if (value instanceof ArrayBuffer) return `<ArrayBuffer ${value.byteLength} bytes>`;
  if (value instanceof Date) return `<Date ${value.toISOString()}>`;
  if (depth >= MAX_DEPTH) {
    if (Array.isArray(value)) return `<array ${value.length}>`;
    return `<${value?.constructor?.name || "object"}>`;
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "<circular>";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const shown = value.slice(0, MAX_ARRAY_ITEMS).map((item) => summarizeTraceValue(item, { stringLimit }, depth + 1, seen));
      if (value.length > shown.length) shown.push(`…+${value.length - shown.length}`);
      return `[${shown.join(", ")}]`;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Object.keys(descriptors).slice(0, MAX_OBJECT_KEYS);
    const fields = [];
    for (const key of keys) {
      const descriptor = descriptors[key];
      const rendered = Object.hasOwn(descriptor, "value")
        ? summarizeTraceValue(descriptor.value, { stringLimit }, depth + 1, seen)
        : "<getter>";
      fields.push(`${JSON.stringify(key)}:${rendered}`);
    }
    const totalKeys = Object.keys(descriptors).length;
    if (totalKeys > keys.length) fields.push(`…+${totalKeys - keys.length}`);
    return `{${fields.join(", ")}}`;
  } catch {
    return `<${value?.constructor?.name || "object"}>`;
  } finally {
    seen.delete(value);
  }
}

function boundedTrace(lines, maxChars) {
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;
  const marker = "\n... trace middle omitted ...\n";
  const remaining = Math.max(0, maxChars - marker.length);
  const head = Math.floor(remaining * 0.3);
  const tail = remaining - head;
  return full.slice(0, head) + marker + full.slice(-tail);
}

function errorText(error, stringLimit = DEFAULT_STRING_LIMIT) {
  if (error instanceof Error) {
    const message = String(error.message || "");
    const rendered = message.length > stringLimit ? `<string ${message.length} chars>` : message;
    const code = typeof error.code === "string" && error.code ? `[${error.code}]` : "";
    return `${error.name || "Error"}${code}: ${rendered}`;
  }
  const text = String(error);
  return text.length > stringLimit ? `<string ${text.length} chars>` : text;
}

// Agent output is one line per call. The event store and history keep span
// identities, precise timings and cursors for correlation.
export function formatElapsed(elapsedMs) {
  return elapsedMs < 1000 ? elapsedMs + "ms" : Math.round(elapsedMs / 100) / 10 + "s";
}

export function formatTrace(events) {
  return events.map(({ line, column, operation, status, elapsedMs, progress }) => {
    const location = line ? "L" + line + (column ? ":" + column : "") + " " : "";
    const duration = formatElapsed(elapsedMs);
    const state = status === "started" ? "running" : status;
    const parts = [location + operation.replace(/^bang\[(\d+)\]@L\d+ /, "bang[$1] "), state, duration];
    if (progress?.text) parts.push(progress.text);
    else if (progress) {
      const { phase, done, total, pending, unit, op } = progress;
      if (phase && !operation.endsWith("." + phase)) parts.push(phase);
      if (done != null) {
        parts.push(total == null ? String(done) : done + "/" + total);
        if (unit) parts.push(unit);
        else if (total == null) parts.push("done");
      }
      if (pending != null && (total == null || done == null)) parts.push(pending + " pending");
      if (op) parts.push(op);
    }
    return parts.join(" ").replace(/[\r\n\t]+/g, " ");
  }).join("\n");
}

function operationLine(event, now, stringLimit) {
  const elapsed = Math.max(0, (event.endedAt ?? now) - event.startedAt);
  const prefix = `op[${event.id}] ${event.label}${event.argsText ? `(${event.argsText})` : ""}`;
  if (event.status === "ok") return `${prefix} -> ok [${elapsed}ms]`;
  if (event.status === "error") return `${prefix} -> ERROR ${errorText(event.error, stringLimit)} [${elapsed}ms]`;
  return `${prefix} -> in_flight [${elapsed}ms]`;
}

// Bang transformation preserves line breaks. The VM adds one wrapper line.
function sourcePosition(label) {
  const bang = /^bang\[\d+\]@L(\d+)/.exec(label);
  if (bang) return { line: Number(bang[1]), column: 1 };
  // Early Node 22 releases predate getCallSites.
  if (!util.getCallSites) {
    const match = /(?:host-apply\.js|evalmachine\.<anonymous>):(\d+):(\d+)/.exec(new Error().stack);
    return match ? { line: Number(match[1]) - 1, column: Number(match[2]) } : {};
  }
  const site = util.getCallSites(12).find(({ scriptName }) =>
    scriptName === "host-apply.js" || scriptName === "evalmachine.<anonymous>");
  return site ? { line: site.lineNumber - 1, column: site.columnNumber ?? site.column } : {};
}

export function createApplyTrace({
  stringLimit = DEFAULT_STRING_LIMIT,
  maxChars = DEFAULT_TRACE_LIMIT,
  maxEvents = 256,
  now = () => Date.now(),
} = {}) {
  const origin = now();
  const owner = Symbol();
  const open = new Map();
  const reporters = new Map();
  const finished = new Map();
  // Re-insertion orders spans by last change. Repeated progress coalesces.
  const changes = new Map();
  let cursor = 0;
  let dropped = 0;
  let onlyInspection = true;
  let closed = false;
  let drained;
  let nextId = 1;

  function changed(event) {
    changes.delete(event.cursor);
    event.cursor = ++cursor;
    changes.set(cursor, event);
  }

  function view(event, timestamp) {
    const { argsText, error, label, startedAt, endedAt, ...fields } = event;
    return {
      ...fields, operation: label, startMs: startedAt - origin,
      ...(endedAt == null ? {} : { endMs: endedAt - origin }),
      elapsedMs: Math.max(0, (endedAt ?? timestamp) - startedAt),
      ...(event.progress && { progress: { ...event.progress } }),
    };
  }

  function snapshot({ after = 0, limit = 64 } = {}) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError("trace expects a nonnegative cursor and positive limit");
    const events = [];
    const timestamp = now();
    for (const event of changes.values()) {
      if (event.cursor <= after) continue;
      events.push(view(event, timestamp));
      if (events.length >= Math.min(limit, maxEvents)) break;
    }
    const last = events.at(-1)?.cursor ?? cursor;
    return { events, cursor: last, more: last < cursor, gap: after < dropped };
  }

  function active() {
    const timestamp = now();
    return Array.from(open.values(), event => view(event, timestamp));
  }

  function captureProgress() {
    const span = currentSpan.getStore();
    const event = span?.owner === owner && open.get(span.id);
    if (!event) return;
    let reporter = reporters.get(event);
    if (!reporter) {
      reporter = createReporter(event, changed);
      reporters.set(event, reporter);
    }
    return reporter.report;
  }

  const start = (label, args = []) => {
    const parent = currentSpan.getStore();
    if (!label.startsWith("host.execution.")) onlyInspection = false;
    const event = {
      id: nextId++,
      label: String(label).slice(0, 256),
      ...(parent?.owner === owner && { parentId: parent.id }),
      ...sourcePosition(label),
      argsText: args.slice(0, MAX_ARRAY_ITEMS).map((arg) => summarizeTraceValue(arg, { stringLimit })).join(", ").slice(0, 1024),
      startedAt: now(),
      endedAt: null,
      status: "started",
      error: null,
    };
    open.set(event.id, event);
    changed(event);
    return event;
  };

  const settle = (event, status, error = null) => {
    if (closed || !open.delete(event.id)) return;
    reporters.get(event)?.close();
    reporters.delete(event);
    if (!open.size && drained) {
      drained.resolve();
      drained = undefined;
    }
    event.status = status;
    event.error = error;
    event.endedAt = now();
    changed(event);
    finished.set(event.id, event);
    if (finished.size > maxEvents) {
      const first = finished.values().next().value;
      finished.delete(first.id);
      changes.delete(first.cursor);
      dropped = first.cursor;
    }
  };

  const complete = (event) => settle(event, "ok");
  const fail = (event, error) => settle(event, "error", error);

  const call = (label, args, invoke) => {
    applyContext.getStore()?.applyGate?.execution?.signal?.throwIfAborted();
    if (closed) throw Object.assign(new Error("Host execution has ended"), { code: "HOST_APPLY_INACTIVE" });
    const event = start(label, args);
    try {
      const value = currentSpan.run({ owner, id: event.id }, invoke);
      if (!isPromiseLike(value)) {
        complete(event);
        return value;
      }
      const pending = Promise.resolve(value).then(
        (result) => {
          complete(event);
          return result;
        },
        (error) => {
          fail(event, error);
          throw error;
        },
      );
      // Cancellation may end the script before it awaits a started operation.
      pending.catch(() => {});
      return pending;
    } catch (error) {
      fail(event, error);
      throw error;
    }
  };

  const syntax = (label, error) => {
    const event = start(label, []);
    fail(event, error);
    return event;
  };

  const renderFailure = (error) => {
    const timestamp = now();
    const lines = ordered().map((event) => operationLine(event, timestamp, stringLimit));
    lines.push(`host_apply -> ERROR ${errorText(error, stringLimit)}`);
    return boundedTrace(lines, maxChars);
  };

  const ordered = () => [...changes.values()].sort((a, b) => a.id - b.id);
  function close() {
    if (closed) return;
    for (const event of open.values()) settle(event, "unknown");
    for (const event of finished.values()) {
      event.argsText = "";
      event.error = null;
    }
    closed = true;
  }
  return Object.freeze({
    start, complete, fail, call, syntax, renderFailure, snapshot, active, captureProgress, close,
    drain: () => open.size ? (drained ??= Promise.withResolvers()).promise : Promise.resolve(),
    inspectionOnly: () => onlyInspection && nextId > 1,
    get events() { return ordered(); },
  });
}

const TRACE_BRANCHES = new Set([
  "profiles",
  "remote",
  "workspace",
  "observe",
  "cdp",
  "browser",
  "frida",
  "elevated",
  "execution",
  "task",
  "inbox",
]);

// Most capability factories freeze their public records. A proxy of a frozen
// target cannot return a different function for a non-writable own method.
// Materialize those records once, wrapping only methods on the public surface.
const capabilityViews = new WeakMap();
const capabilityTargets = new WeakMap();

// Handle ownership is checked against the factory object. Only unwrap views
// created here, never caller-provided proxies or objects with matching IDs.
export function capabilityTarget(value) {
  return capabilityTargets.get(value) ?? value;
}

function tracedCapability(target, name) {
  if (!target || typeof target !== "object") return target;
  if (capabilityViews.has(target)) return capabilityViews.get(target);
  const methods = new WeakMap();
  let view;
  const method = (key, fn) => {
    if (methods.has(fn)) return methods.get(fn);
    const wrapper = new Proxy(fn, {
      apply(original, receiver, args) {
        const trace = applyContext.getStore()?.applyGate?.trace;
        const invoke = () => Reflect.apply(original, receiver === view ? target : receiver, args);
        return trace ? trace.call(name + "." + key, [], invoke) : invoke();
      },
    });
    methods.set(fn, wrapper);
    return wrapper;
  };
  if (Object.isFrozen(target)) {
    const descriptors = Object.getOwnPropertyDescriptors(target);
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (typeof descriptor.value === "function") descriptor.value = method(key, descriptor.value);
      if (descriptor.get) descriptor.get = descriptor.get.bind(target);
    }
    view = Object.freeze(Object.create(Object.getPrototypeOf(target), descriptors));
  } else {
    view = new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key);
        if (typeof value !== "function" || typeof key !== "string" || key === "constructor") return value;
        const own = Reflect.getOwnPropertyDescriptor(object, key);
        if (own?.configurable === false && own.writable === false) return value;
        return method(key, value);
      },
    });
  }
  capabilityViews.set(target, view);
  capabilityTargets.set(view, capabilityTarget(target));
  return view;
}

export function createTracedHostApi(host, trace) {
  const nestedCache = new WeakMap();

  const wrap = (target, path, allowNested) => {
    if (!target || typeof target !== "object") return target;
    if (nestedCache.has(target)) return nestedCache.get(target);
    const proxy = new Proxy(target, {
      get(current, property, receiver) {
        const value = Reflect.get(current, property, receiver);
        if (typeof property === "symbol") return value;
        const name = String(property);
        const childPath = `${path}.${name}`;
        if (typeof value === "function") {
          return (...args) => {
            const active = applyContext.getStore()?.applyGate?.trace ?? trace;
            return active.call(childPath, args, () => {
              const result = Reflect.apply(value, current, args);
              if (childPath !== "host.elevated.load") return result;
              const [capability] = args;
              return isPromiseLike(result)
                ? Promise.resolve(result).then(api => tracedCapability(api, capability))
                : tracedCapability(result, capability);
            });
          };
        }
        if (allowNested && value && typeof value === "object" && TRACE_BRANCHES.has(name)) {
          return wrap(value, childPath, true);
        }
        return value;
      },
      set(current, property, value, receiver) {
        return Reflect.set(current, property, value, receiver);
      },
    });
    nestedCache.set(target, proxy);
    return proxy;
  };

  return wrap(host, "host", true);
}

export function bangTraceLabel(cell) {
  const number = Number(cell?.bangIndex ?? 0) || "?";
  const line = Number(cell?.headerLine ?? 0) || "?";
  const profile = cell?.profile ? ` ${cell.profile}` : "";
  return `bang[${number}]@L${line} ${cell?.operation || "unknown"}${profile}`;
}

export function bangTraceArgs(cell) {
  if (!cell) return [];
  if (cell.operation === "write") return [cell.path, cell.payload];
  if (cell.operation === "run" || cell.operation === "console" || cell.operation === "patch") return [cell.payload];
  return [];
}
