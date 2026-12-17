import { createInterface } from "node:readline";
import {
  attach,
  captureWindowLive,
  clickAt,
  cursorPosition,
  dragTo,
  dispatch,
  encodePNG,
  foregroundWindow,
  initialize,
  isWindow,
  listWindows,
  normalizeKey,
  postClickToHwnd,
  postKey,
  postText,
  postWheel,
  processImagePath,
  screenshot,
  scrollWheel,
  sendKeys,
  serialize,
  type as typePhysical,
  uninitialize,
  windowProcessId,
  windowTree,
} from "umbriel";
import User32 from "@bun-win32/user32";

const MAX_NATIVE_DEPTH = 16;
const MESSAGE_NAMES = Object.freeze({
  WM_NULL: 0x0000,
  WM_CLOSE: 0x0010,
  WM_COMMAND: 0x0111,
});

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === "object") {
    if (value.__hostRegExp) return new RegExp(value.__hostRegExp.source, value.__hostRegExp.flags || "");
    if (value.__hostBigInt != null) return BigInt(value.__hostBigInt);
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = decode(item);
    return out;
  }
  return value;
}

function safe(value) {
  if (typeof value === "bigint") return `0x${value.toString(16)}`;
  if (Array.isArray(value)) return value.map(safe);
  if (value && typeof value === "object") {
    if (value instanceof Uint8Array) return { bytes: value.byteLength };
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = safe(item);
    return out;
  }
  return value;
}

function targetError(code, message, data = {}) {
  const error = new Error(message);
  error.code = code;
  error.data = data;
  return error;
}

function hwndText(hWnd) {
  return `0x${BigInt(hWnd).toString(16)}`;
}

function parseHwnd(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  const text = String(value ?? "").trim();
  if (!text) return 0n;
  return BigInt(text);
}

function samePattern(value, expected, { caseInsensitive = false } = {}) {
  if (expected === undefined) return true;
  const actual = String(value ?? "");
  if (expected instanceof RegExp) {
    const flags = expected.flags.replace(/[gy]/g, "");
    return new RegExp(expected.source, flags).test(actual);
  }
  return caseInsensitive
    ? actual.toLowerCase() === String(expected).toLowerCase()
    : actual === String(expected);
}

function processMatches(processId, expected) {
  if (expected === undefined) return true;
  if (typeof expected === "number" || typeof expected === "bigint") return processId === Number(expected);
  if (expected && typeof expected === "object" && !(expected instanceof RegExp)) {
    if (expected.pid !== undefined && processId !== Number(expected.pid)) return false;
    const path = processImagePath(processId);
    const base = path.replaceAll("/", "\\").split("\\").pop() || "";
    if (expected.path !== undefined && !samePattern(path, expected.path, { caseInsensitive: true })) return false;
    if (expected.exe !== undefined && !samePattern(base, expected.exe, { caseInsensitive: true })) return false;
    if (expected.name !== undefined && !samePattern(base, expected.name, { caseInsensitive: true })) return false;
    return true;
  }
  const path = processImagePath(processId);
  const base = path.replaceAll("/", "\\").split("\\").pop() || "";
  if (expected instanceof RegExp) return samePattern(base, expected) || samePattern(path, expected);
  const want = String(expected).toLowerCase();
  return base.toLowerCase() === want || path.toLowerCase() === want;
}

function publicTopWindow(window) {
  return {
    hWnd: hwndText(window.hWnd),
    title: window.title || "",
    text: window.title || "",
    className: window.className || "",
    processId: Number(window.processId) || 0,
    controlId: 0,
    rect: null,
    visible: true,
  };
}

function publicNativeWindow(node, processId, ancestor = null) {
  return {
    hWnd: hwndText(node.hWnd),
    title: node.text || "",
    text: node.text || "",
    className: node.className || "",
    processId,
    controlId: Number(node.controlId) || 0,
    rect: node.rect || null,
    visible: Array.isArray(node.styles) ? node.styles.includes("WS_VISIBLE") : null,
    ancestor,
  };
}

function matchWindow(candidate, selector = {}) {
  if (selector.hWnd !== undefined && parseHwnd(selector.hWnd) !== parseHwnd(candidate.hWnd)) return false;
  if (selector.processId !== undefined && candidate.processId !== Number(selector.processId)) return false;
  if (!processMatches(candidate.processId, selector.process)) return false;
  if (!samePattern(candidate.title, selector.title)) return false;
  if (!samePattern(candidate.text, selector.text)) return false;
  if (!samePattern(candidate.className, selector.className)) return false;
  if (selector.controlId !== undefined && candidate.controlId !== Number(selector.controlId)) return false;
  if (selector.visible !== undefined && candidate.visible !== null && candidate.visible !== Boolean(selector.visible)) return false;
  return true;
}

function exactWindow(hWnd) {
  if (hWnd === 0n || !isWindow(hWnd)) return null;
  const processId = windowProcessId(hWnd);
  const node = windowTree(hWnd, 0);
  return publicNativeWindow(node, processId);
}

function rootMatches(selector = {}) {
  if (selector.hWnd !== undefined) {
    const candidate = exactWindow(parseHwnd(selector.hWnd));
    return candidate && matchWindow(candidate, selector) ? [candidate] : [];
  }
  return listWindows({ includeUntitled: true }).map(publicTopWindow).filter((candidate) => matchWindow(candidate, selector));
}

function flattenChildren(node, processId, ancestor, output) {
  for (const child of node.children || []) {
    const current = publicNativeWindow(child, processId, ancestor);
    output.push(current);
    flattenChildren(child, processId, current.hWnd, output);
  }
}

function descendantMatches(parent, selector = {}) {
  const tree = windowTree(parseHwnd(parent.hWnd), MAX_NATIVE_DEPTH);
  const descendants = [];
  flattenChildren(tree, parent.processId, parent.hWnd, descendants);
  return descendants.filter((candidate) => matchWindow(candidate, selector));
}

function resolveQuery(query) {
  const levels = Array.isArray(query?.levels) ? query.levels : [];
  if (levels.length === 0) throw targetError("invalid_target", "GUI window target has no selector levels.");
  let candidates = rootMatches(levels[0]?.selector || {});
  for (let index = 1; index < levels.length; index += 1) {
    const selector = levels[index]?.selector || {};
    const next = [];
    for (const parent of candidates) next.push(...descendantMatches(parent, selector));
    candidates = next;
  }
  return candidates;
}

function summarizeMatches(matches) {
  return matches.slice(0, 20).map((match) => ({
    hWnd: match.hWnd,
    title: match.title,
    className: match.className,
    processId: match.processId,
    controlId: match.controlId,
    rect: match.rect,
    ancestor: match.ancestor || undefined,
  }));
}

function requireSingleWindow(query) {
  const matches = resolveQuery(query);
  if (matches.length === 0) {
    throw targetError("target_absent", "host.gui window target matched 0 windows.", { query, matches: [] });
  }
  if (matches.length > 1) {
    throw targetError(
      "ambiguous_target",
      `host.gui window target matched ${matches.length} windows; refine the selector.`,
      { query, count: matches.length, matches: summarizeMatches(matches) },
    );
  }
  return matches[0];
}

function observed() {
  return {
    foreground: hwndText(foregroundWindow()),
    cursor: cursorPosition(),
  };
}

function pointFor(hWnd, point = {}) {
  const x = Math.trunc(Number(point.x));
  const y = Math.trunc(Number(point.y));
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw targetError("invalid_point", "GUI point requires finite x and y.");
  const space = point.space || "client";
  if (space === "screen") return { x, y, space };
  if (space !== "client") throw targetError("invalid_point", `Unsupported coordinate space ${JSON.stringify(space)}; use client or screen.`);
  const buffer = Buffer.alloc(8);
  buffer.writeInt32LE(x, 0);
  buffer.writeInt32LE(y, 4);
  if (User32.ClientToScreen(hWnd, buffer.ptr) === 0) {
    throw targetError("coordinate_conversion_failed", `ClientToScreen failed for ${hwndText(hWnd)}.`);
  }
  return { x: buffer.readInt32LE(0), y: buffer.readInt32LE(4), space: "screen", from: { x, y, space: "client" } };
}

function publicElement(element) {
  const read = (fn, fallback = null) => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  const native = read(() => element.nativeWindowHandle, 0n);
  return {
    role: read(() => element.controlTypeName, ""),
    name: read(() => element.name, ""),
    automationId: read(() => element.automationId, ""),
    className: read(() => element.className, ""),
    bounds: read(() => element.boundingRectangle, null),
    enabled: read(() => element.isEnabled, null),
    nativeWindowHandle: native ? hwndText(native) : null,
  };
}

function withWindow(query, fn) {
  const target = requireSingleWindow(query);
  return fn(target, parseHwnd(target.hWnd));
}

async function withAttachedWindow(query, fn) {
  return await withWindow(query, async (target, hWnd) => {
    const window = attach(hWnd);
    try {
      return await fn(target, window);
    } finally {
      window.release();
    }
  });
}

function elementMatches(window, selector) {
  const matches = window.findAll(selector || {});
  try {
    return matches.map(publicElement);
  } finally {
    for (const element of matches) element.release();
  }
}

async function withSingleElement(query, selector, fn) {
  return await withAttachedWindow(query, async (target, window) => {
    const matches = window.findAll(selector || {});
    if (matches.length === 0) {
      throw targetError("target_absent", "host.gui UI target matched 0 elements.", { selector, matches: [] });
    }
    if (matches.length > 1) {
      const summaries = matches.slice(0, 20).map(publicElement);
      for (const element of matches) element.release();
      throw targetError(
        "ambiguous_target",
        `host.gui UI target matched ${matches.length} elements; refine the selector.`,
        { selector, count: matches.length, matches: summaries },
      );
    }
    const element = matches[0];
    try {
      return await fn(target, window, element);
    } finally {
      element.release();
    }
  });
}

function pngResult(bytes, via, target) {
  if (!bytes || bytes.byteLength === 0) return { available: false, via, target };
  return {
    available: true,
    via,
    mimeType: "image/png",
    bytes: bytes.byteLength,
    data: Buffer.from(bytes).toString("base64"),
    target,
  };
}

async function handle(op, args) {
  switch (op) {
    case "worker.status":
      return { pid: process.pid, bun: Bun.version, platform: process.platform };

    case "window.matches":
      return summarizeMatches(resolveQuery(args.query));

    case "window.current":
      return requireSingleWindow(args.query);

    case "window.nativeTree":
      return withWindow(args.query, (target, hWnd) => ({
        target,
        tree: safe(windowTree(hWnd, Math.max(0, Math.min(MAX_NATIVE_DEPTH, Number(args.maxDepth ?? 12))))),
      }));

    case "window.capture":
      return await withWindow(args.query, async (target, hWnd) => {
        const via = String(args.via || "");
        if (via === "printWindow") return pngResult(screenshot(hWnd), via, target);
        if (via === "wgc") {
          const frame = await captureWindowLive(hWnd, { timeoutMs: Number(args.timeoutMs ?? 1500) });
          return frame === null ? { available: false, via, target } : pngResult(encodePNG(frame.rgb, frame.width, frame.height), via, target);
        }
        throw targetError("invalid_capture_transport", "host.gui capture requires via: printWindow or wgc.");
      });

    case "window.activate":
      return withWindow(args.query, (target, hWnd) => {
        const before = observed();
        const apiReturned = User32.SetForegroundWindow(hWnd) !== 0;
        const after = observed();
        return {
          target,
          requested: target.hWnd,
          apiReturned,
          acquired: parseHwnd(after.foreground) === hWnd,
          observedBefore: before,
          observedAfter: after,
        };
      });

    case "window.postClick":
      return withWindow(args.query, (target, hWnd) => {
        const point = pointFor(hWnd, args.point);
        const before = observed();
        const delivered = postClickToHwnd(hWnd, point.x, point.y, args.button || "left");
        const after = observed();
        return { target, point, transport: "message", delivered, verified: null, observedBefore: before, observedAfter: after };
      });

    case "window.postWheel":
      return withWindow(args.query, (target, hWnd) => {
        const point = pointFor(hWnd, args.point);
        const before = observed();
        const delivered = postWheel(hWnd, point.x, point.y, Number(args.notches ?? 0));
        const after = observed();
        return { target, point, transport: "message", delivered, verified: null, observedBefore: before, observedAfter: after };
      });

    case "window.postKey":
      return withWindow(args.query, (target, hWnd) => {
        const before = observed();
        const delivered = postKey(hWnd, String(args.key || ""));
        const after = observed();
        return { target, transport: "message", delivered, verified: null, observedBefore: before, observedAfter: after };
      });

    case "window.postText":
      return withWindow(args.query, (target, hWnd) => {
        const before = observed();
        const delivered = postText(hWnd, String(args.text ?? ""));
        const after = observed();
        return { target, transport: "message", delivered, verified: null, observedBefore: before, observedAfter: after };
      });

    case "window.physicalClick":
      return withWindow(args.query, (target, hWnd) => {
        const point = pointFor(hWnd, args.point);
        const before = observed();
        clickAt(point.x, point.y);
        const after = observed();
        return { target, point, transport: "physical", attempted: true, verified: null, observedBefore: before, observedAfter: after };
      });

    case "window.physicalKey":
    case "window.physicalType":
      return withWindow(args.query, (target, hWnd) => {
        const before = observed();
        if (parseHwnd(before.foreground) !== hWnd) {
          throw targetError("target_not_foreground", "Physical keyboard input requires the target to be foreground; activate it explicitly first.", { target, foreground: before.foreground });
        }
        if (op === "window.physicalKey") sendKeys(normalizeKey(String(args.combo ?? "")));
        else typePhysical(String(args.text ?? ""));
        return { target, transport: "physical", attempted: true, verified: null, observedBefore: before, observedAfter: observed() };
      });

    case "window.physicalDrag":
      return withWindow(args.query, (target, hWnd) => {
        const from = pointFor(hWnd, args.from);
        const to = pointFor(hWnd, args.to);
        const before = observed();
        dragTo(from.x, from.y, to.x, to.y);
        return { target, from, to, transport: "physical", attempted: true, verified: null, observedBefore: before, observedAfter: observed() };
      });

    case "window.physicalWheel":
      return withWindow(args.query, (target, hWnd) => {
        const point = pointFor(hWnd, args.point);
        const notches = Number(args.notches);
        if (!Number.isInteger(notches)) throw targetError("invalid_wheel", "Physical wheel requires integer notches.");
        const before = observed();
        scrollWheel(point.x, point.y, notches, Boolean(args.horizontal));
        return { target, point, transport: "physical", attempted: true, verified: null, observedBefore: before, observedAfter: observed() };
      });

    case "window.rawPostMessage":
      return withWindow(args.query, (target, hWnd) => {
        const raw = args.message;
        const message = typeof raw === "string" ? MESSAGE_NAMES[raw] : Number(raw);
        if (!Number.isInteger(message)) throw targetError("invalid_message", `Unknown Win32 message ${JSON.stringify(raw)}.`);
        const wParam = BigInt(args.wParam ?? 0);
        const lParam = BigInt(args.lParam ?? 0);
        const before = observed();
        const delivered = User32.PostMessageW(hWnd, message, wParam, lParam) !== 0;
        const after = observed();
        return { target, message, wParam: wParam.toString(), lParam: lParam.toString(), delivered, verified: null, observedBefore: before, observedAfter: after };
      });

    case "uia.inspectWindow":
      return withAttachedWindow(args.query, (target, window) => ({
        target,
        tree: serialize(window, args.options || {}),
      }));

    case "uia.elementMatches":
      return withAttachedWindow(args.query, (target, window) => ({ target, matches: elementMatches(window, args.selector || {}) }));

    case "uia.inspectElement":
      return withSingleElement(args.query, args.selector || {}, (target, _window, element) => ({
        target,
        element: publicElement(element),
        tree: serialize(element, args.options || {}),
      }));

    case "uia.action":
      return withSingleElement(args.query, args.selector || {}, (target, _window, element) => {
        const before = observed();
        let result = null;
        switch (args.action) {
          case "invoke": element.invoke(); break;
          case "setValue": element.setValue(String(args.value ?? "")); result = { value: element.value }; break;
          case "toggle": element.toggle(); result = { toggleState: element.toggleState }; break;
          case "select": element.select(); result = { selected: element.isSelected }; break;
          case "focus": element.focus(); break;
          default: throw targetError("invalid_uia_action", `Unknown UIA action ${JSON.stringify(args.action)}.`);
        }
        const after = observed();
        return {
          target,
          element: publicElement(element),
          transport: "uia",
          action: args.action,
          result,
          verified: null,
          observedBefore: before,
          observedAfter: after,
        };
      });

    case "desktop.dispatch":
      return await withAttachedWindow(args.query, async (target, window) => {
        const action = { ...(args.action || {}) };
        if (action.coordinate && action.space === "client") {
          const point = pointFor(parseHwnd(target.hWnd), { x: action.coordinate[0], y: action.coordinate[1], space: "client" });
          action.coordinate = [point.x, point.y];
        }
        delete action.space;
        const before = observed();
        const outcome = await dispatch(window, action, args.options || {});
        const after = observed();
        const value = { ...outcome };
        if (outcome.screenshot instanceof Uint8Array) {
          value.screenshot = pngResult(outcome.screenshot, "desktop", target);
        }
        return { target, ...value, observedBefore: before, observedAfter: after };
      });

    default:
      throw targetError("unknown_operation", `Unknown GUI worker operation ${JSON.stringify(op)}.`);
  }
}

initialize();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  let request;
  try {
    request = JSON.parse(line);
    const value = await handle(String(request.op || ""), decode(request.args || {}));
    process.stdout.write(`${JSON.stringify({ id: request.id, ok: true, value: safe(value) })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      id: request?.id ?? null,
      ok: false,
      error: {
        code: error?.code || "worker_error",
        message: error instanceof Error ? error.message : String(error),
        data: safe(error?.data || null),
      },
    })}\n`);
  }
}

try {
  uninitialize();
} catch {
  // process teardown
}
