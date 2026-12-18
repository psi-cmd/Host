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

function operationLine(event, now, stringLimit) {
  const elapsed = Math.max(0, (event.endedAt ?? now) - event.startedAt);
  const prefix = `op[${event.id}] ${event.label}${event.argsText ? `(${event.argsText})` : ""}`;
  if (event.status === "ok") return `${prefix} -> ok [${elapsed}ms]`;
  if (event.status === "error") return `${prefix} -> ERROR ${errorText(event.error, stringLimit)} [${elapsed}ms]`;
  return `${prefix} -> in_flight [${elapsed}ms]`;
}

export function createApplyTrace({
  stringLimit = DEFAULT_STRING_LIMIT,
  maxChars = DEFAULT_TRACE_LIMIT,
  now = () => Date.now(),
} = {}) {
  let nextId = 1;
  const events = [];

  const start = (label, args = []) => {
    const event = {
      id: nextId++,
      label: String(label),
      argsText: args.map((arg) => summarizeTraceValue(arg, { stringLimit })).join(", "),
      startedAt: now(),
      endedAt: null,
      status: "started",
      error: null,
    };
    events.push(event);
    return event;
  };

  const complete = (event) => {
    if (event.status !== "started") return;
    event.status = "ok";
    event.endedAt = now();
  };

  const fail = (event, error) => {
    if (event.status !== "started") return;
    event.status = "error";
    event.error = error;
    event.endedAt = now();
  };

  const call = (label, args, invoke) => {
    const event = start(label, args);
    let value;
    try {
      value = invoke();
    } catch (error) {
      fail(event, error);
      throw error;
    }
    if (!isPromiseLike(value)) {
      complete(event);
      return value;
    }
    return Promise.resolve(value).then(
      (result) => {
        complete(event);
        return result;
      },
      (error) => {
        fail(event, error);
        throw error;
      },
    );
  };

  const syntax = (label, error) => {
    const event = start(label, []);
    fail(event, error);
    return event;
  };

  const renderFailure = (error) => {
    const timestamp = now();
    const lines = events.map((event) => operationLine(event, timestamp, stringLimit));
    lines.push(`host_apply -> ERROR ${errorText(error, stringLimit)}`);
    return boundedTrace(lines, maxChars);
  };

  return Object.freeze({ start, complete, fail, call, syntax, renderFailure, events });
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
  "task",
  "inbox",
]);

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
          return (...args) => trace.call(childPath, args, () => Reflect.apply(value, current, args));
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
