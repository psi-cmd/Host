import { HostGuiWindow, requestHostGui } from "./gui.mjs";
import { types } from "node:util";

function cloneSelector(selector) {
  if (selector == null) return {};
  if (typeof selector !== "object" || Array.isArray(selector)) {
    throw new Error("host.desktop window selector must be an object.");
  }
  return { ...selector };
}

function processSelector(target) {
  if (typeof target === "number" || typeof target === "bigint") return { pid: Number(target) };
  if (typeof target === "string" || types.isRegExp(target)) return target;
  if (target && typeof target === "object" && !Array.isArray(target)) return { ...target };
  throw new Error("host.desktop.process requires a pid, executable name/pattern, or process selector object.");
}

function query(selector) {
  return { levels: [{ selector: cloneSelector(selector) }] };
}

function descendantQuery(current, selector) {
  return { levels: [...current.levels, { selector: cloneSelector(selector) }] };
}

function pointAction(name, point = {}, extra = {}) {
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`host.desktop ${name} requires finite x and y.`);
  return {
    action: name,
    coordinate: [Math.trunc(x), Math.trunc(y)],
    space: point.space || "client",
    ...extra,
  };
}

export class HostDesktopWindow {
  constructor(windowQuery) {
    this.hostType = "host.desktop.window";
    this.query = windowQuery;
  }

  window(selector) {
    return new HostDesktopWindow(descendantQuery(this.query, selector));
  }

  async matches(opts = {}) {
    return await requestHostGui("window.matches", { query: this.query }, opts);
  }

  async current(opts = {}) {
    return await requestHostGui("window.current", { query: this.query }, opts);
  }

  async dispatch(action, options = {}, opts = {}) {
    return await requestHostGui("desktop.dispatch", { query: this.query, action, options }, opts);
  }

  async screenshot(opts = {}) {
    const result = await this.dispatch({ action: "screenshot" }, {}, opts);
    return result.screenshot || { available: false, via: "desktop", target: result.target };
  }

  async click(point, opts = {}) {
    return await this.dispatch(pointAction("left_click", point), { cursorless: opts.cursorless ?? true }, opts);
  }

  async rightClick(point, opts = {}) {
    return await this.dispatch(pointAction("right_click", point), { cursorless: opts.cursorless ?? true }, opts);
  }

  async doubleClick(point, opts = {}) {
    return await this.dispatch(pointAction("double_click", point), { cursorless: opts.cursorless ?? true }, opts);
  }

  async scroll(point, direction = "down", amount = 3, opts = {}) {
    return await this.dispatch(
      pointAction("scroll", point, { scrollDirection: direction, scrollAmount: amount }),
      { cursorless: opts.cursorless ?? true },
      opts,
    );
  }

  async key(combo, opts = {}) {
    return await this.dispatch({ action: "key", text: String(combo) }, { cursorless: opts.cursorless ?? true }, opts);
  }

  async type(text, opts = {}) {
    return await this.dispatch({ action: "type", text: String(text) }, { cursorless: opts.cursorless ?? true }, opts);
  }

  toGui() {
    return new HostGuiWindow(this.query);
  }

  ui(selector) {
    return this.toGui().ui(selector);
  }

  get uia() {
    return this.toGui().uia;
  }

  toJSON() {
    return { type: "host.desktop.window", query: this.query };
  }
}

class HostDesktopProcess {
  constructor(target) {
    this.hostType = "host.desktop.process";
    this.target = processSelector(target);
  }

  window(selector = {}) {
    return new HostDesktopWindow(query({ ...cloneSelector(selector), process: this.target }));
  }

  async windows(selector = {}, opts = {}) {
    return await this.window(selector).matches(opts);
  }
}

export function createHostDesktopApi() {
  return Object.freeze({
    process(target) {
      return new HostDesktopProcess(target);
    },
    window(selector = {}) {
      return new HostDesktopWindow(query(selector));
    },
    async windows(selector = {}, opts = {}) {
      return await new HostDesktopWindow(query(selector)).matches(opts);
    },
  });
}
