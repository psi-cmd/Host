import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installPlaywrightHumanizer } from "./humanizer.mjs";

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
export const DEFAULT_CAMOUFOX_PROFILE_DIR = path.join(os.homedir(), ".cache", "camoufox-profiles", "main");
export const DEFAULT_CHROME_PROFILE_DIR = path.join(os.homedir(), ".cache", "chrome-profiles", "main");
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
  const text = raw == null || String(raw).trim() === "" ? defaultDir : String(raw).trim();
  return path.resolve(text);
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
    throw new Error("Camoufox browser payload is missing; see host/bootstrap/browser.md for the required local browser installation.");
  }
  ensureCamoufoxInstallDir();
  const { launchOptions } = await import("camoufox-js");
  const { firefox } = await import("playwright-core");
  const { user_data_dir: _userDataDir, userDataDir: _userDataDirCamel, ...rest } = launchOpts;
  const profileDir = resolveCamoufoxProfileDir(launchOpts);
  fs.mkdirSync(profileDir, { recursive: true });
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
  const profileDir = resolveBrowserProfileDir("chrome", launchOpts);
  fs.mkdirSync(profileDir, { recursive: true });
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
    newPage() {
      return session.context.newPage();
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

function createBrowserSession({ engine, userDataDir, browser, context, headless }) {
  const sessionKey = browserSessionKey(engine, userDataDir);
  const session = {
    id: allocateBrowserId(),
    engine,
    userDataDir,
    browser,
    context,
    headless: headless !== false,
    closed: false,
    leaseIds: new Set(),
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
  const {
    engine: _engine,
    restartIfNoPages: _restartIfNoPages,
    reuseExistingMode: _reuseExistingMode,
    ...launchOpts
  } = bag;
  const pwTimeout = playwrightLaunchTimeoutForDeadline(timeoutMs);
  const profileDir = resolveBrowserProfileDir(engine, launchOpts);
  const headless = camoufoxHeadless(launchOpts);
  let live = lookupLiveSession(engine, profileDir);
  if (live && (!browserSessionConnected(live) || (restartIfNoPages && !browserSessionHasOpenPages(live)))) {
    await live.close().catch(() => {});
    live = null;
  }
  if (live) {
    if (live.headless !== headless && !reuseExistingMode) {
      throw new Error(
        `host.browser.launch headless ${headless} conflicts with live session headless ${live.headless} for ${JSON.stringify(profileDir)}. Close that browser or use a different userDataDir.`,
      );
    }
    return createBrowserHandle(live, "shared");
  }

  const launch = launchBrowserImpl || (engine === "chrome" ? defaultLaunchChrome : defaultLaunchFirefox);
  const launchHeadless = engine === "chrome" ? headless : camoufoxLaunchHeadless(launchOpts);
  const browser = await launch({ ...launchOpts, headless: launchHeadless }, pwTimeout);
  let context;
  try {
    const existing = typeof browser.contexts === "function" ? browser.contexts() : [];
    context = persistentContextByBrowser.get(browser) ?? existing[0];
    if (!context) {
      context = await browser.newContext({ viewport: null });
    }
    applyPlaywrightTimeouts(context, pwTimeout);
    if (!launchBrowserImpl) installPlaywrightHumanizer(browser);
    (await loadTurnstileGuard())?.installTurnstileGuard(context, { headless });
  } catch (error) {
    await browser.close?.().catch(() => {});
    throw error;
  }
  const session = createBrowserSession({ engine, userDataDir: profileDir, browser, context, headless });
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
