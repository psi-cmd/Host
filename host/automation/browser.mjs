import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { hostCachePath } from "../cache-paths.mjs";
import { HostError } from "../errors.mjs";
import { installPlaywrightHumanizer } from "./humanizer.mjs";

export const BROWSER_RESTARTED_CODE = "HOST_BROWSER_RESTARTED";
export const BROWSER_RESTARTED_MESSAGE =
  "Host restarted this browser (for example to switch headless mode); pages opened before the restart are closed. Open a new page from the same handle and retry.";

const require = createRequire(import.meta.url);
const restartedOwners = new WeakSet();
const restartErrorConnections = new WeakSet();
let restartWaitErrorsInstalled = false;

function installPlaywrightRestartErrors(browser) {
  const connection = browser._connection;
  if (restartErrorConnections.has(connection)) return;
  const root = path.dirname(require.resolve("playwright-core/package.json"));
  const { TargetClosedError } = require(path.join(root, "lib/client/errors.js"));
  function restartError(owner, cause) {
    if (!restartedOwners.has(owner) || !(cause instanceof TargetClosedError) || cause.code === BROWSER_RESTARTED_CODE) return cause;
    // Keep the native error type for Playwright methods that handle closure.
    const error = new TargetClosedError(BROWSER_RESTARTED_MESSAGE);
    error.code = BROWSER_RESTARTED_CODE;
    error.cause = cause;
    return error;
  }

  // After Playwright disposes a dispatcher, later calls lose its close reason.
  // Translate closure errors at the pinned client boundary, where the original
  // owner is still known. Native pages, frames, and locators stay intact.
  const sendMessage = connection.sendMessageToServer;
  connection.sendMessageToServer = function (owner, ...args) {
    return sendMessage.call(this, owner, ...args).catch(cause => { throw restartError(owner, cause); });
  };
  restartErrorConnections.add(connection);

  // Client-side event waits can fail without a protocol reply.
  if (restartWaitErrorsInstalled) return;
  const { Waiter } = require(path.join(root, "lib/client/waiter.js"));
  const waitForPromise = Waiter.prototype.waitForPromise;
  Waiter.prototype.waitForPromise = function (...args) {
    return waitForPromise.apply(this, args).catch(cause => { throw restartError(this._channelOwner, cause); });
  };
  restartWaitErrorsInstalled = true;
}

function markRestartedOwners(browser) {
  // Playwright removes targets from this tree when they close. Take the
  // snapshot before shutdown so earlier manual closes keep their own errors.
  const pending = [browser];
  while (pending.length) {
    const owner = pending.pop();
    restartedOwners.add(owner);
    for (const child of owner._objects?.values() ?? []) pending.push(child);
  }
}

// The Cloudflare challenge guard is optional: a checkout without turnstile.mjs
// launches browsers without it. Loaded on first launch (it imports back into
// the runtime through ocr.mjs, so a module-level await would deadlock).
let turnstileModule = null;
function loadTurnstileGuard() {
  turnstileModule ??= import("./turnstile.mjs").catch((error) => {
    if (error?.code === "ERR_MODULE_NOT_FOUND" && String(error.message).includes("turnstile.mjs")) return null;
    throw error;
  });
  return turnstileModule;
}

export const DEFAULT_CAMOUFOX_INSTALL_DIR = path.join(os.homedir(), ".cache", "camoufox");
// Browser profiles (cookies, logins, site storage) belong to the deployment:
// they live under its .cache (the Host directory, or HOST_HOME). The Camoufox
// browser files above are the same for every deployment and stay per user.
export const BROWSER_PROFILES_DIR = hostCachePath("browser-profiles");
export const DEFAULT_CAMOUFOX_PROFILE_DIR = path.join(BROWSER_PROFILES_DIR, "camoufox", "main");
export const DEFAULT_CHROME_PROFILE_DIR = path.join(BROWSER_PROFILES_DIR, "chrome", "main");
// Where the default profiles lived before they moved into the deployment.
const LEGACY_DEFAULT_PROFILE_DIRS = {
  camoufox: () => path.join(os.homedir(), ".cache", "camoufox-profiles", "main"),
  chrome: () => path.join(os.homedir(), ".cache", "chrome-profiles", "main"),
};
export const PLAYWRIGHT_TIMEOUT_SLACK_MS = 3_000;
export const MIN_PLAYWRIGHT_LAUNCH_TIMEOUT_MS = 20_000;

const PLAYWRIGHT_OBJECT_TYPES = new Set([
  "APIRequestContext",
  "APIResponse",
  "Accessibility",
  "Browser",
  "BrowserContext",
  "CDPSession",
  "Clock",
  "ConsoleMessage",
  "Coverage",
  "Dialog",
  "Download",
  "ElementHandle",
  "FileChooser",
  "Frame",
  "JSHandle",
  "Keyboard",
  "Locator",
  "Mouse",
  "Page",
  "Request",
  "Response",
  "Route",
  "Selectors",
  "Touchscreen",
  "Tracing",
  "Video",
  "WebSocket",
  "Worker",
]);

const sessions = new Map();
const leases = new Map();
const byUserDataDir = new Map();
const browserHandles = new WeakSet();
const persistentContextByBrowser = new WeakMap();
let launchBrowserImpl = null;

export function ensureCamoufoxInstallDir() {
  if (!process.env.CAMOUFOX_INSTALL_DIR || !String(process.env.CAMOUFOX_INSTALL_DIR).trim()) {
    process.env.CAMOUFOX_INSTALL_DIR = DEFAULT_CAMOUFOX_INSTALL_DIR;
  }
  return process.env.CAMOUFOX_INSTALL_DIR;
}

export function isCamoufoxInstalled() {
  return fs.existsSync(path.join(ensureCamoufoxInstallDir(), "version.json"));
}

export function resolveCamoufoxProfileDir(opts = {}) {
  return resolveBrowserProfileDir("camoufox", opts);
}

export function resolveBrowserProfileDir(engine, opts = {}) {
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  const envProfileDir = engine === "chrome" ? process.env.CHROME_USER_DATA_DIR : process.env.CAMOUFOX_USER_DATA_DIR;
  const raw = bag.user_data_dir ?? bag.userDataDir ?? envProfileDir;
  const defaultDir = engine === "chrome" ? DEFAULT_CHROME_PROFILE_DIR : DEFAULT_CAMOUFOX_PROFILE_DIR;
  let text = raw == null || String(raw).trim() === "" ? defaultDir : String(raw).trim();
  if (text === "~" || /^~[\\/]/.test(text)) text = path.join(os.homedir(), text.slice(1));
  // A name or relative path is a profile of this engine under the deployment's
  // browser-profiles folder, wherever the Host process was started from.
  return path.isAbsolute(text) ? path.resolve(text) : path.resolve(BROWSER_PROFILES_DIR, engine === "chrome" ? "chrome" : "camoufox", text);
}

/**
 * Move a default profile from its old home-directory location the first time
 * the new location is used, so existing logins carry over. If the move fails
 * (the old profile is in use, or on another drive), keep using it where it is.
 * Returns the directory to launch with.
 */
export function adoptLegacyProfile(target, legacy, log = (line) => console.error(line)) {
  if (!legacy || fs.existsSync(target) || !fs.existsSync(legacy)) return target;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(legacy, target);
    log(`host.browser: moved the browser profile ${legacy} to ${target}`);
    return target;
  } catch (error) {
    log(`host.browser: could not move the browser profile ${legacy} to ${target} (${error.code || error.message}); using it where it is`);
    return legacy;
  }
}

function launchProfileDir(engine, launchOpts) {
  const profileDir = resolveBrowserProfileDir(engine, launchOpts);
  const defaultDir = engine === "chrome" ? DEFAULT_CHROME_PROFILE_DIR : DEFAULT_CAMOUFOX_PROFILE_DIR;
  const dir = profileDir === defaultDir ? adoptLegacyProfile(profileDir, LEGACY_DEFAULT_PROFILE_DIRS[engine]()) : profileDir;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function camoufoxHeadless(opts = {}) {
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  return bag.headless !== false;
}

export function camoufoxLaunchHeadless(opts = {}) {
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  if (bag.headless === false) return false;
  if (bag.headless === "virtual") return "virtual";
  return true;
}

export function isHostBrowserSession(value) {
  return browserHandles.has(value);
}

export function hostBrowserSessionCount() {
  return sessions.size;
}

export function setHostBrowserLaunchForTest(fn) {
  launchBrowserImpl = typeof fn === "function" ? fn : null;
}

export function playwrightTimeoutForDeadline(deadlineMs) {
  const deadline = Number(deadlineMs);
  if (!Number.isFinite(deadline) || deadline <= 0) return 22_000;
  return Math.max(1_000, Math.floor(deadline) - PLAYWRIGHT_TIMEOUT_SLACK_MS);
}

export function playwrightLaunchTimeoutForDeadline(deadlineMs) {
  return Math.max(MIN_PLAYWRIGHT_LAUNCH_TIMEOUT_MS, playwrightTimeoutForDeadline(deadlineMs));
}

function playwrightTypeName(value) {
  if (!value || typeof value !== "object") return "";
  const ctor = value.constructor?.name;
  if (ctor && PLAYWRIGHT_OBJECT_TYPES.has(ctor)) return ctor;
  const channel = typeof value._type === "string" ? value._type : "";
  if (channel && PLAYWRIGHT_OBJECT_TYPES.has(channel) && typeof value._guid === "string") return channel;
  return "";
}

export function playwrightJsonStub(value) {
  const kind = playwrightTypeName(value);
  if (!kind) return null;
  const stub = { type: `playwright.${kind}` };
  if ((kind === "Page" || kind === "Frame" || kind === "Request" || kind === "Response") && typeof value.url === "function") {
    try {
      stub.url = value.url();
    } catch {
      // ignore
    }
  }
  return stub;
}

function allocateBrowserId() {
  return `b${crypto.randomBytes(4).toString("hex")}`;
}

function applyPlaywrightTimeouts(target, timeoutMs) {
  if (target && typeof target.setDefaultTimeout === "function") target.setDefaultTimeout(timeoutMs);
  if (target && typeof target.setDefaultNavigationTimeout === "function") {
    target.setDefaultNavigationTimeout(timeoutMs);
  }
}

async function defaultLaunchFirefox(launchOpts, pwTimeout) {
  if (!isCamoufoxInstalled()) {
    throw new HostError(
      "HOST_BROWSER_UNAVAILABLE",
      `The Camoufox browser is not installed in ${ensureCamoufoxInstallDir()}. Run npm run browser:camoufox in the Host repository to download it (see docs/setup/browser.md), or launch with { engine: "chrome" } to use an installed Google Chrome.`,
      { details: { engine: "camoufox", installDir: ensureCamoufoxInstallDir() } },
    );
  }
  ensureCamoufoxInstallDir();
  const { launchOptions } = await import("camoufox-js");
  const { firefox } = await import("playwright-core");
  const { user_data_dir: _userDataDir, userDataDir: _userDataDirCamel, ...rest } = launchOpts;
  const profileDir = launchProfileDir("camoufox", launchOpts);
  const fromOptions = await launchOptions({
    ...rest, humanize: false,
    config: rest.config ? { ...rest.config, humanize: false } : undefined,
    headless: camoufoxLaunchHeadless(rest),
  });
  const context = await firefox.launchPersistentContext(profileDir, {
    ...fromOptions,
    timeout: pwTimeout,
    viewport: fromOptions.viewport ?? null,
  });
  const browser = context.browser();
  if (!browser) throw new Error("Camoufox persistent context has no browser.");
  persistentContextByBrowser.set(browser, context);
  return browser;
}

async function defaultLaunchChrome(launchOpts, pwTimeout) {
  const { chromium } = await import("playwright-core");
  const { user_data_dir: _userDataDir, userDataDir: _userDataDirCamel, channel: _channel, ...rest } = launchOpts;
  const profileDir = launchProfileDir("chrome", launchOpts);
  const context = await chromium.launchPersistentContext(profileDir, {
    ...rest,
    channel: "chrome",
    timeout: pwTimeout,
    viewport: rest.viewport ?? null,
  });
  const browser = context.browser();
  if (!browser) throw new Error("Chrome persistent context has no browser.");
  persistentContextByBrowser.set(browser, context);
  return browser;
}

function createBrowserHandle(session, mode) {
  const id = allocateBrowserId();
  const lease = { session, released: false };
  leases.set(id, lease);
  session.leaseIds.add(id);
  const handle = {
    id,
    engine: session.engine,
    mode,
    get closed() {
      return lease.released || session.closed || !browserSessionConnected(session);
    },
    get browser() {
      return session.browser;
    },
    get context() {
      return session.context;
    },
    get userDataDir() {
      return session.userDataDir;
    },
    get headless() {
      return session.headless;
    },
    get generation() {
      return session.generation;
    },
    async newPage() {
      await session.ready();
      return session.context.newPage();
    },
    setHeadless(value) {
      return session.restart({ headless: value }).then(() => handle);
    },
    restart() {
      return session.restart().then(() => handle);
    },
    pages() {
      return session.context.pages();
    },
    close() {
      return closeHostBrowserSession(id);
    },
  };
  browserHandles.add(handle);
  return handle;
}

function browserSessionKey(engine, profileDir) {
  return `${engine}\0${profileDir}`;
}

function lookupLiveSession(engine, profileDir) {
  const key = browserSessionKey(engine, profileDir);
  const existing = byUserDataDir.get(key);
  if (existing && !existing.closed) return existing;
  if (existing) byUserDataDir.delete(key);
  return null;
}

function browserSessionConnected(session) {
  if (!session || session.closed) return false;
  const isConnected = session.browser?.isConnected;
  if (typeof isConnected !== "function") return true;
  try {
    return isConnected.call(session.browser) !== false;
  } catch {
    return false;
  }
}

function browserSessionHasOpenPages(session) {
  try {
    return session.context.pages().some((page) => {
      if (typeof page?.isClosed !== "function") return true;
      try {
        return !page.isClosed();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

async function startBrowser(engine, launchOpts, pwTimeout) {
  const launch = launchBrowserImpl || (engine === "chrome" ? defaultLaunchChrome : defaultLaunchFirefox);
  const headless = camoufoxHeadless(launchOpts);
  const launchHeadless = engine === "chrome" ? headless : camoufoxLaunchHeadless(launchOpts);
  let browser;
  try {
    browser = await launch({ ...launchOpts, headless: launchHeadless }, pwTimeout);
  } catch (cause) {
    let remedy;
    if (cause?.code === "ERR_MODULE_NOT_FOUND" || cause?.code === "MODULE_NOT_FOUND") {
      remedy = "Run npm install in the Host repository.";
    } else if (/Chromium distribution 'chrome' is not found|executable doesn't exist at/i.test(cause?.message)) {
      remedy = launchOpts.executablePath ? "Check the configured executablePath."
        : engine === "chrome" ? "Install Google Chrome." : "Run npm run browser:camoufox.";
    } else {
      throw cause;
    }
    throw new HostError("HOST_BROWSER_UNAVAILABLE", `Cannot launch ${engine}. ${remedy} See docs/setup/browser.md. ${cause.message}`, { cause, details: { engine } });
  }
  let context;
  try {
    const existing = typeof browser.contexts === "function" ? browser.contexts() : [];
    context = persistentContextByBrowser.get(browser) ?? existing[0];
    if (!context) {
      context = await browser.newContext({ viewport: null });
    }
    applyPlaywrightTimeouts(context, pwTimeout);
    if (!launchBrowserImpl) {
      installPlaywrightHumanizer(browser);
      installPlaywrightRestartErrors(browser);
    }
    (await loadTurnstileGuard())?.installTurnstileGuard(context, { headless });
  } catch (error) {
    await browser.close?.().catch(() => {});
    throw error;
  }
  return { browser, context, headless };
}

// One live browser per engine and profile directory. Handles read browser and
// context through the session, so restart() can replace the process in place
// (another headless mode, or after it died) without invalidating any handle.
function createBrowserSession({ engine, userDataDir, browser, context, headless, launchOpts, pwTimeout }) {
  const sessionKey = browserSessionKey(engine, userDataDir);
  const session = {
    id: allocateBrowserId(),
    engine,
    userDataDir,
    browser,
    context,
    headless: headless !== false,
    launchOpts: { ...launchOpts },
    pwTimeout,
    generation: 1,
    restarting: null,
    closed: false,
    leaseIds: new Set(),
    // Wait for a restart in progress; revive a browser that died underneath.
    async ready() {
      if (this.restarting) await this.restarting;
      if (!this.closed && !browserSessionConnected(this)) await this.restart();
    },
    restart({ headless: nextHeadless, timeoutMs } = {}) {
      if (this.closed) return Promise.reject(new Error(`browser session for ${JSON.stringify(this.userDataDir)} is closed.`));
      this.restarting ??= (async () => {
        const opts = { ...this.launchOpts };
        if (nextHeadless !== undefined) opts.headless = nextHeadless;
        markRestartedOwners(this.browser);
        await this.context?.close?.({ reason: BROWSER_RESTARTED_MESSAGE }).catch(() => {});
        await this.browser?.close?.({ reason: BROWSER_RESTARTED_MESSAGE }).catch(() => {});
        const pw = timeoutMs === undefined ? this.pwTimeout : playwrightLaunchTimeoutForDeadline(timeoutMs);
        const started = await startBrowser(this.engine, opts, pw);
        this.browser = started.browser;
        this.context = started.context;
        this.headless = started.headless !== false;
        this.launchOpts = opts;
        this.generation += 1;
        return this;
      })().finally(() => {
        this.restarting = null;
      });
      return this.restarting;
    },
    async close() {
      if (this.closed) return { id: this.id, closed: true };
      this.closed = true;
      sessions.delete(this.id);
      if (byUserDataDir.get(sessionKey) === this) byUserDataDir.delete(sessionKey);
      for (const leaseId of this.leaseIds) {
        const lease = leases.get(leaseId);
        if (lease) lease.released = true;
        leases.delete(leaseId);
      }
      this.leaseIds.clear();
      try {
        await this.browser.close();
      } catch {
        // ignore
      }
      return { id: this.id, closed: true };
    },
  };
  sessions.set(session.id, session);
  byUserDataDir.set(sessionKey, session);
  return session;
}

export async function launchHostBrowser(opts = {}, { timeoutMs } = {}) {
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  const engine = bag.engine == null || String(bag.engine).trim() === "" ? "camoufox" : String(bag.engine).trim();
  if (engine !== "camoufox" && engine !== "chrome") {
    throw new Error(`host.browser.launch engine ${JSON.stringify(engine)} is not supported.`);
  }
  const restartIfNoPages = bag.restartIfNoPages === true;
  const reuseExistingMode = bag.reuseExistingMode === true;
  const switchMode = bag.switchMode === true;
  const {
    engine: _engine,
    restartIfNoPages: _restartIfNoPages,
    reuseExistingMode: _reuseExistingMode,
    switchMode: _switchMode,
    ...launchOpts
  } = bag;
  const pwTimeout = playwrightLaunchTimeoutForDeadline(timeoutMs);
  const profileDir = resolveBrowserProfileDir(engine, launchOpts);
  const headless = camoufoxHeadless(launchOpts);
  const live = lookupLiveSession(engine, profileDir);
  if (live) {
    if (live.restarting) await live.restarting;
    const modeDiffers = live.headless !== headless;
    if (modeDiffers && !switchMode && !reuseExistingMode) {
      throw new Error(
        `host.browser.launch headless ${headless} conflicts with live session headless ${live.headless} for ${JSON.stringify(profileDir)}. Pass switchMode: true to restart that browser in place (its open pages close; existing handles keep working), reuseExistingMode: true to share it as it is, or use a different userDataDir.`,
      );
    }
    if (modeDiffers && switchMode) {
      await live.restart({ headless: launchOpts.headless, timeoutMs });
    } else if (!browserSessionConnected(live) || (restartIfNoPages && !browserSessionHasOpenPages(live))) {
      await live.restart({ timeoutMs });
    }
    return createBrowserHandle(live, "shared");
  }

  const started = await startBrowser(engine, launchOpts, pwTimeout);
  const session = createBrowserSession({ engine, userDataDir: profileDir, ...started, launchOpts, pwTimeout });
  return createBrowserHandle(session, "persistent");
}

export async function closeHostBrowserSession(id) {
  const key = String(id);
  const lease = leases.get(key);
  if (!lease) return { id: key, closed: true };
  if (lease.released) return { id: key, closed: true };
  lease.released = true;
  leases.delete(key);
  lease.session.leaseIds.delete(key);
  if (lease.session.leaseIds.size === 0) await lease.session.close();
  return { id: key, closed: true };
}

export async function closeAllHostBrowserSessions() {
  const open = [...sessions.values()];
  await Promise.all(open.map((session) => session.close().catch(() => {})));
  sessions.clear();
  byUserDataDir.clear();
  leases.clear();
}
