import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CAMOUFOX_INSTALL_DIR = path.join(os.homedir(), ".cache", "camoufox");
export const DEFAULT_CAMOUFOX_PROFILE_DIR = path.join(os.homedir(), ".cache", "camoufox-profiles", "main");
export const PLAYWRIGHT_TIMEOUT_SLACK_MS = 3_000;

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
const browserHandles = new WeakSet();
let launchFirefoxImpl = null;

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
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  const raw = bag.user_data_dir ?? bag.userDataDir ?? process.env.CAMOUFOX_USER_DATA_DIR;
  const text = raw == null || String(raw).trim() === "" ? DEFAULT_CAMOUFOX_PROFILE_DIR : String(raw).trim();
  return path.resolve(text);
}

export function isHostBrowserSession(value) {
  return browserHandles.has(value);
}

export function hostBrowserSessionCount() {
  return sessions.size;
}

export function setHostBrowserLaunchForTest(fn) {
  launchFirefoxImpl = typeof fn === "function" ? fn : null;
}

export function playwrightTimeoutForDeadline(deadlineMs) {
  const deadline = Number(deadlineMs);
  if (!Number.isFinite(deadline) || deadline <= 0) return 22_000;
  return Math.max(1_000, Math.floor(deadline) - PLAYWRIGHT_TIMEOUT_SLACK_MS);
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
  ensureCamoufoxInstallDir();
  const { launchOptions } = await import("camoufox-js");
  const { firefox } = await import("playwright-core");
  const { user_data_dir: _userDataDir, userDataDir: _userDataDirCamel, ...rest } = launchOpts;
  const profileDir = resolveCamoufoxProfileDir(launchOpts);
  fs.mkdirSync(profileDir, { recursive: true });
  const fromOptions = await launchOptions(rest);
  const context = await firefox.launchPersistentContext(profileDir, {
    ...fromOptions,
    timeout: pwTimeout,
    viewport: fromOptions.viewport ?? null,
  });
  const browser = context.browser();
  if (!browser) throw new Error("Camoufox persistent context has no browser.");
  return browser;
}

function createBrowserHandle(session) {
  const handle = {
    id: session.id,
    engine: session.engine,
    get closed() {
      return session.closed;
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
    newPage() {
      return session.context.newPage();
    },
    pages() {
      return session.context.pages();
    },
    close() {
      return closeHostBrowserSession(session.id);
    },
  };
  browserHandles.add(handle);
  return handle;
}

export async function launchHostBrowser(opts = {}, { timeoutMs } = {}) {
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  const engine = bag.engine == null || String(bag.engine).trim() === "" ? "camoufox" : String(bag.engine).trim();
  if (engine !== "camoufox") {
    throw new Error(`host.browser.launch engine ${JSON.stringify(engine)} is not supported.`);
  }
  const { engine: _engine, ...launchOpts } = bag;
  const pwTimeout = playwrightTimeoutForDeadline(timeoutMs);
  const profileDir = resolveCamoufoxProfileDir(launchOpts);
  const launch = launchFirefoxImpl || defaultLaunchFirefox;
  const browser = await launch(launchOpts, pwTimeout);
  let context;
  try {
    const existing = typeof browser.contexts === "function" ? browser.contexts() : [];
    context = existing[0] ?? (await browser.newContext({ viewport: null }));
    applyPlaywrightTimeouts(context, pwTimeout);
  } catch (error) {
    await browser.close?.().catch(() => {});
    throw error;
  }
  const session = {
    id: allocateBrowserId(),
    engine,
    userDataDir: profileDir,
    browser,
    context,
    closed: false,
    async close() {
      if (this.closed) return { id: this.id, closed: true };
      this.closed = true;
      sessions.delete(this.id);
      try {
        await this.browser.close();
      } catch {
        // ignore
      }
      return { id: this.id, closed: true };
    },
  };
  sessions.set(session.id, session);
  return createBrowserHandle(session);
}

export async function closeHostBrowserSession(id) {
  const session = sessions.get(String(id));
  if (!session) return { id: String(id), closed: true };
  return session.close();
}

export async function closeAllHostBrowserSessions() {
  const open = [...sessions.values()];
  sessions.clear();
  await Promise.all(open.map((session) => session.close().catch(() => {})));
}
