import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostError } from "../errors.mjs";
import { applyDeadlineGate } from "../apply/gate.mjs";

let planner;
function inputPlanner() {
  return planner ??= import("@jwriter20/myuri").catch((cause) => {
    planner = undefined;
    if (cause.code !== "ERR_MODULE_NOT_FOUND") throw cause;
    throw new HostError("HOST_BROWSER_UNAVAILABLE", "Humanized input needs @jwriter20/myuri. Run npm install in the Host repository or set host.humanize = false (see docs/setup/browser.md).", { cause });
  });
}

export function humanizeEnabled(override) {
  return override ?? (applyDeadlineGate.getStore()?.hostApi?.humanize !== false);
}

const streams = new WeakMap();
function rngFor(owner, { makeRng, generateRandomSeed }) {
  let rng = streams.get(owner);
  if (!rng) {
    rng = makeRng(generateRandomSeed());
    streams.set(owner, rng);
  }
  return rng;
}

async function play(steps, at, dispatch, wait) {
  const start = performance.now();
  for (const step of steps) {
    const remaining = at(step) - (performance.now() - start);
    if (remaining > 0) await wait(remaining);
    await dispatch(step);
  }
}

async function move(owner, from, to, dispatch, wait, dragging = false) {
  if (from.x === to.x && from.y === to.y) return dispatch(to);
  const api = await inputPlanner();
  const points = api.planMove(from, to, rngFor(owner, api), dragging ? { overshoot: false } : {});
  return play(points, p => p.t, dispatch, wait);
}

// Preserve the requested displacement and axis. Myuri supplies the timing
// and distribution, not a different scroll target or modifier chord.
async function wheel(owner, dx, dy, dispatch, wait) {
  const api = await inputPlanner();
  for (const [axis, delta] of [["y", dy], ["x", dx]]) {
    if (!delta) continue;
    const events = api.planWheel(0, delta, rngFor(owner, api)).filter(s => s[0] === "wheel");
    const total = events.reduce((n, s) => n + s[2], 0);
    if (!total) {
      await dispatch(axis === "x" ? delta : 0, axis === "y" ? delta : 0);
      continue;
    }
    let sent = 0;
    await play(events, s => s[3], async s => {
      const amount = s === events.at(-1) ? delta - sent : s[2] * delta / total;
      sent += amount;
      await dispatch(axis === "x" ? amount : 0, axis === "y" ? amount : 0);
    }, wait);
  }
}

// Host uses local, pinned Playwright. Integrate at its input layer, keeping
// Locator/Page actionability and retries intact. Only Host browsers opt in.
const require = createRequire(import.meta.url);
const hostBrowsers = new WeakSet();
let playwrightInstalled = false;

export function installPlaywrightHumanizer(browser) {
  const impl = browser?._connection?.toImpl?.(browser);
  if (!impl) throw new Error("Host humanizer requires local Playwright");
  hostBrowsers.add(impl);
  if (playwrightInstalled) return;
  const root = path.dirname(require.resolve("playwright-core/package.json"));
  const { Mouse, Keyboard } = require(path.join(root, "lib/server/input.js"));
  const enabled = input => hostBrowsers.has(input._page.browserContext._browser) && humanizeEnabled();
  const rawMove = Mouse.prototype.move;
  const rawClick = Mouse.prototype.click;
  const rawWheel = Mouse.prototype.wheel;
  const rawType = Keyboard.prototype.type;

  Mouse.prototype.move = async function(progress, x, y, options = {}) {
    // Explicit steps already constitute a caller-defined movement plan.
    if (!enabled(this) || (options.steps ?? 1) !== 1)
      return rawMove.call(this, progress, x, y, options);
    return move(this, this.currentPoint(), { x, y },
      p => rawMove.call(this, progress, p.x, p.y, options),
      ms => progress.wait(ms), this._buttons.size > 0);
  };

  Mouse.prototype.click = async function(progress, x, y, options = {}) {
    if (!enabled(this)) return rawClick.call(this, progress, x, y, options);
    const { delay, clickCount = 1 } = options;
    await this.move(progress, x, y, { forClick: true });
    const api = await inputPlanner();
    const plan = api.planClick(rngFor(this, api), { clickCount });
    await progress.wait(plan.dwellMs);
    const start = performance.now();
    for (const [i, [down, up]] of plan.presses.entries()) {
      if (delay == null) {
        const remaining = down - (performance.now() - start);
        if (remaining > 0) await progress.wait(remaining);
      } else if (i && delay > 0) {
        await progress.wait(delay);
      }
      await this.down(progress, { ...options, clickCount: i + 1 });
      const hold = delay ?? up - down;
      if (hold > 0) await progress.wait(hold);
      await this.up(progress, { ...options, clickCount: i + 1 });
    }
  };

  Mouse.prototype.wheel = async function(progress, dx, dy) {
    if (!enabled(this) || (!dx && !dy))
      return rawWheel.call(this, progress, dx, dy);
    return wheel(this, dx, dy,
      (x, y) => rawWheel.call(this, progress, x, y),
      ms => progress.wait(ms));
  };

  Keyboard.prototype.type = async function(progress, text, options = {}) {
    // Preserve explicit delays, held modifiers and control characters.
    // Do not simulate typos: this is an exact text input API.
    if (!enabled(this) || options?.delay != null || this._pressedKeys.size ||
        /[\u0000-\u001f\u007f]/u.test(text))
      return rawType.call(this, progress, text, options);
    const api = await inputPlanner();
    const steps = api.planType(text, rngFor(this, api), { mistakeMultiplier: 0 });
    return play(steps, s => s[0], async ([, kind, key]) => {
      if (kind === "insert") await this.insertText(progress, key);
      else await this[kind](progress, key);
    }, ms => progress.wait(ms));
  };
  playwrightInstalled = true;
}

const buttonMasks = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };
const ordinaryMouseKeys = new Set(["type", "x", "y", "button", "buttons", "modifiers", "clickCount", "deltaX", "deltaY", "pointerType"]);

// CDP's explicit protocol transport remains available through humanize:false.
export function createCdpHumanizer(send) {
  const state = { x: 0, y: 0, buttons: 0 };
  const held = new Map();
  let tail = Promise.resolve();
  async function dispatch(params, opts, enabled) {
    const { type, x, y, button = "none" } = params;
    const known = Number.isFinite(x) && Number.isFinite(y);
    const basic = known && (!params.pointerType || params.pointerType === "mouse") &&
      Object.keys(params).every(k => ordinaryMouseKeys.has(k));
    const raw = p => send("Input.dispatchMouseEvent", p, opts);
    const next = async p => {
      const result = await raw(p);
      if (p.type !== "mouseWheel" && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        state.x = p.x;
        state.y = p.y;
      }
      if (p.buttons != null) state.buttons = p.buttons;
      else if (p.type === "mousePressed") state.buttons |= buttonMasks[p.button] ?? 0;
      else if (p.type === "mouseReleased") state.buttons &= ~(buttonMasks[p.button] ?? 0);
      return result;
    };
    if (!enabled || !basic) {
      if (type === "mousePressed" || type === "mouseReleased") held.delete(button);
      return next(params);
    }
    if (type === "mouseMoved") {
      const start = { x: state.x, y: state.y };
      let result;
      await move(state, start, { x, y }, async p => {
        result = await next({ ...params, x: p.x, y: p.y });
      }, sleep, Boolean(params.buttons ?? state.buttons));
      return result;
    }
    if (type === "mousePressed") {
      if (state.x !== x || state.y !== y) {
        await move(state, { x: state.x, y: state.y }, { x, y },
          p => next({ type: "mouseMoved", x: p.x, y: p.y, button: "none",
            buttons: state.buttons, modifiers: params.modifiers ?? 0 }), sleep, Boolean(state.buttons));
      }
      const api = await inputPlanner();
      const plan = api.planClick(rngFor(state, api));
      if (plan.dwellMs > 0) await sleep(plan.dwellMs);
      const result = await next(params);
      held.set(button, { at: performance.now(), ms: plan.presses[0][1] });
      return result;
    }
    if (type === "mouseReleased") {
      const hold = held.get(button);
      held.delete(button);
      if (hold) {
        const remaining = hold.ms - (performance.now() - hold.at);
        if (remaining > 0) await sleep(remaining);
      }
      return next(params);
    }
    if (type === "mouseWheel" && Number.isFinite(params.deltaX) && Number.isFinite(params.deltaY) &&
        (params.deltaX || params.deltaY)) {
      let result;
      await wheel(state, params.deltaX, params.deltaY, async (dx, dy) => {
        result = await next({ ...params, deltaX: dx, deltaY: dy });
      }, sleep);
      return result;
    }
    return next(params);
  }
  return (method, params, opts) => {
    if (method !== "Input.dispatchMouseEvent" || !params || typeof params !== "object")
      return send(method, params, opts);
    const enabled = humanizeEnabled(opts?.humanize);
    const pending = tail.then(() => dispatch(params, opts, enabled));
    tail = pending.catch(() => {});
    return pending;
  };
}
