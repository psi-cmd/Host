import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_CAMOUFOX_PROFILE_DIR,
  DEFAULT_CHROME_PROFILE_DIR,
  hostBrowserSessionCount,
  isCamoufoxInstalled,
  playwrightJsonStub,
  playwrightTimeoutForDeadline,
  playwrightLaunchTimeoutForDeadline,
  MIN_PLAYWRIGHT_LAUNCH_TIMEOUT_MS,
  resolveBrowserProfileDir,
  resolveCamoufoxProfileDir,
  camoufoxHeadless,
  useWslCamoufoxBackend,
  setHostBrowserLaunchForTest,
  windowsPathToWsl,
  wslCamoufoxEnvFromLaunchOpts,
} from "./browser.mjs";
import { freezeJsonValue } from "./observe.mjs";
import { closeAllHostSessions, runHostEdit } from "./runtime.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

class Page {
  constructor(url = "about:blank", onClose = null) {
    this._url = url;
    this._closed = false;
    this._onClose = onClose;
    this.child = this;
  }
  url() {
    return this._url;
  }
  isClosed() {
    return this._closed;
  }
  async close() {
    if (this._closed) return;
    this._closed = true;
    this._onClose?.(this);
  }
  async goto(url) {
    this._url = String(url);
  }
  async title() {
    return "";
  }
  async screenshot() {
    return PNG_1X1;
  }
}

class Locator {}

function mockLaunch(_opts, pwTimeout) {
  const pages = [];
  const context = {
    defaultTimeout: 0,
    defaultNavigationTimeout: 0,
    setDefaultTimeout(ms) {
      context.defaultTimeout = ms;
    },
    setDefaultNavigationTimeout(ms) {
      context.defaultNavigationTimeout = ms;
    },
    async newPage() {
      const page = new Page("about:blank", (closedPage) => {
        const index = pages.indexOf(closedPage);
        if (index >= 0) pages.splice(index, 1);
      });
      pages.push(page);
      return page;
    },
    pages() {
      return pages.slice();
    },
  };
  const browser = {
    closed: false,
    isConnected() {
      return !browser.closed;
    },
    contexts() {
      return [];
    },
    async newContext() {
      return context;
    },
    async close() {
      browser.closed = true;
    },
  };
  browser._pwTimeout = pwTimeout;
  return browser;
}

test.afterEach(async () => {
  setHostBrowserLaunchForTest(null);
  await closeAllHostSessions("test done");
});

test("playwrightTimeoutForDeadline stays under the apply deadline", () => {
  assert.equal(playwrightTimeoutForDeadline(25_000), 22_000);
  assert.equal(playwrightTimeoutForDeadline(10_000), 7_000);
  assert.equal(playwrightTimeoutForDeadline(2_000), 1_000);
});

test("playwrightLaunchTimeoutForDeadline does not squeeze Camoufox under 20s", () => {
  assert.equal(playwrightLaunchTimeoutForDeadline(25_000), 22_000);
  assert.equal(playwrightLaunchTimeoutForDeadline(5_000), MIN_PLAYWRIGHT_LAUNCH_TIMEOUT_MS);
  assert.equal(playwrightLaunchTimeoutForDeadline(2_000), MIN_PLAYWRIGHT_LAUNCH_TIMEOUT_MS);
});

test("resolveCamoufoxProfileDir defaults to the fixed main profile", () => {
  assert.equal(resolveCamoufoxProfileDir(), DEFAULT_CAMOUFOX_PROFILE_DIR);
  const custom = path.join(os.tmpdir(), "camoufox-alt");
  assert.equal(resolveCamoufoxProfileDir({ user_data_dir: custom }), path.resolve(custom));
});

test("resolveBrowserProfileDir gives Chrome its own persistent profile", () => {
  assert.equal(resolveBrowserProfileDir("chrome"), DEFAULT_CHROME_PROFILE_DIR);
  assert.notEqual(DEFAULT_CHROME_PROFILE_DIR, DEFAULT_CAMOUFOX_PROFILE_DIR);
  const custom = path.join(os.tmpdir(), "chrome-alt");
  assert.equal(resolveBrowserProfileDir("chrome", { user_data_dir: custom }), path.resolve(custom));
});

test("camoufoxHeadless defaults true unless headless is false", () => {
  assert.equal(camoufoxHeadless(), true);
  assert.equal(camoufoxHeadless({}), true);
  assert.equal(camoufoxHeadless({ headless: true }), true);
  assert.equal(camoufoxHeadless({ headless: "virtual" }), true);
  assert.equal(camoufoxHeadless({ headless: false }), false);
});

test("useWslCamoufoxBackend is opt-in; Windows defaults to native", () => {
  if (process.platform !== "win32") {
    assert.equal(useWslCamoufoxBackend(), false);
    return;
  }
  const prev = process.env.CAMOUFOX_BACKEND;
  try {
    delete process.env.CAMOUFOX_BACKEND;
    assert.equal(useWslCamoufoxBackend(), false);
    process.env.CAMOUFOX_BACKEND = "windows";
    assert.equal(useWslCamoufoxBackend(), false);
    process.env.CAMOUFOX_BACKEND = "wsl";
    assert.equal(useWslCamoufoxBackend(), true);
    process.env.CAMOUFOX_BACKEND = "linux";
    assert.equal(useWslCamoufoxBackend(), true);
  } finally {
    if (prev === undefined) delete process.env.CAMOUFOX_BACKEND;
    else process.env.CAMOUFOX_BACKEND = prev;
  }
});

test("wslCamoufoxEnvFromLaunchOpts forwards coop, addon, and eval flags", () => {
  assert.deepEqual(wslCamoufoxEnvFromLaunchOpts({}), {});
  const addon = "C:/Users/me/projects/chatgpt-tools-app/host-elevated/doi-article/playwright-captcha-addon";
  assert.deepEqual(
    wslCamoufoxEnvFromLaunchOpts({
      disable_coop: true,
      mainWorldEval: true,
      humanize: true,
      addons: [addon],
    }),
    {
      CAMOUFOX_DISABLE_COOP: "1",
      CAMOUFOX_MAIN_WORLD_EVAL: "1",
      CAMOUFOX_HUMANIZE: "1",
      CAMOUFOX_ADDONS: JSON.stringify([windowsPathToWsl(addon)]),
    },
  );
});

test("wslCamoufoxEnvFromLaunchOpts forwards os, locale, and fingerprint", () => {
  assert.equal(wslCamoufoxEnvFromLaunchOpts({ os: "windows" }).CAMOUFOX_OS, "windows");
  assert.equal(wslCamoufoxEnvFromLaunchOpts({ os: ["windows", "macos"] }).CAMOUFOX_OS, JSON.stringify(["windows", "macos"]));
  assert.equal(wslCamoufoxEnvFromLaunchOpts({ locale: "en-US" }).CAMOUFOX_LOCALE, "en-US");
  assert.equal(
    wslCamoufoxEnvFromLaunchOpts({ fingerprint: { navigator: { userAgent: "Mozilla/5.0" } } }).CAMOUFOX_FINGERPRINT,
    JSON.stringify({ navigator: { userAgent: "Mozilla/5.0" } }),
  );
});

test("playwrightJsonStub and freezeJsonValue do not dump a Page graph", () => {
  const page = new Page("https://example.com/");
  assert.deepEqual(playwrightJsonStub(page), { type: "playwright.Page", url: "https://example.com/" });
  assert.deepEqual(playwrightJsonStub(new Locator()), { type: "playwright.Locator" });
  assert.deepEqual(freezeJsonValue({ page, loc: new Locator() }), {
    page: { type: "playwright.Page", url: "https://example.com/" },
    loc: { type: "playwright.Locator" },
  });
});

test("hung host.browser.launch survives apply; unhung session is closed", async () => {
  setHostBrowserLaunchForTest(mockLaunch);
  const hung = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
const page = await host.ns.web.newPage();
await page.goto("about:blank");
return {
  id: host.ns.web.id,
  engine: host.ns.web.engine,
  userDataDir: host.ns.web.userDataDir,
  headless: host.ns.web.headless,
  timeout: host.ns.web.context.defaultTimeout,
  navTimeout: host.ns.web.context.defaultNavigationTimeout,
};
`);
  assert.match(hung.value.id, /^b[0-9a-f]{8}$/);
  assert.equal(hung.value.engine, "camoufox");
  assert.equal(hung.value.userDataDir, DEFAULT_CAMOUFOX_PROFILE_DIR);
  assert.equal(hung.value.headless, true);
  assert.equal(hung.value.timeout, 22_000);
  assert.equal(hung.value.navTimeout, 22_000);
  assert.equal(hostBrowserSessionCount(), 1);

  const again = await runHostEdit(
    `
const page = host.ns.web.pages()[0];
return { closed: host.ns.web.closed, url: page.url(), count: host.ns.web.pages().length };
`,
    { id: hung.id },
  );
  assert.equal(again.value.closed, false);
  assert.equal(again.value.url, "about:blank");
  assert.equal(again.value.count, 1);

  const dropped = await runHostEdit(`
const web = await host.browser.launch({ engine: "camoufox" });
return { id: web.id };
`);
  assert.match(dropped.value.id, /^b[0-9a-f]{8}$/);
  assert.equal(hostBrowserSessionCount(), 1);
});

test("short apply deadline still gives Camoufox a 20s launch window", async () => {
  setHostBrowserLaunchForTest(mockLaunch);
  const result = await runHostEdit(
    `
host.ns.web = await host.browser.launch({ engine: "camoufox" });
return {
  timeout: host.ns.web.context.defaultTimeout,
  navTimeout: host.ns.web.context.defaultNavigationTimeout,
};
`,
    { timeoutMs: 5_000 },
  );
  assert.equal(result.value.timeout, MIN_PLAYWRIGHT_LAUNCH_TIMEOUT_MS);
  assert.equal(result.value.navTimeout, MIN_PLAYWRIGHT_LAUNCH_TIMEOUT_MS);
});

test("returning a Page freezes to a playwright stub", async () => {
  setHostBrowserLaunchForTest(mockLaunch);
  const result = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
const page = await host.ns.web.newPage();
return page;
`);
  assert.deepEqual(result.value, { type: "playwright.Page", url: "about:blank" });
});

test("host.close drops a hung browser session", async () => {
  setHostBrowserLaunchForTest(mockLaunch);
  const first = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
return { id: host.ns.web.id };
`);
  assert.equal(hostBrowserSessionCount(), 1);
  await runHostEdit("return await host.close();", { id: first.id });
  assert.equal(hostBrowserSessionCount(), 0);
});

test("unhung launch with no other lease is closed when the apply returns", async () => {
  setHostBrowserLaunchForTest(mockLaunch);
  const result = await runHostEdit(`
const web = await host.browser.launch({ engine: "camoufox" });
return { id: web.id, mode: web.mode };
`);
  assert.match(result.value.id, /^b[0-9a-f]{8}$/);
  assert.equal(result.value.mode, "persistent");
  assert.equal(hostBrowserSessionCount(), 0);
});

test("two flows reuse one Camoufox; host.close of one keeps the other", async () => {
  let launches = 0;
  setHostBrowserLaunchForTest((opts, pwTimeout) => {
    launches += 1;
    return mockLaunch(opts, pwTimeout);
  });
  const first = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
const page = await host.ns.web.newPage();
await page.goto("about:blank");
return { id: host.ns.web.id, mode: host.ns.web.mode };
`);
  assert.equal(first.value.mode, "persistent");
  assert.equal(hostBrowserSessionCount(), 1);
  assert.equal(launches, 1);

  const second = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
return {
  id: host.ns.web.id,
  mode: host.ns.web.mode,
  pages: host.ns.web.pages().map((page) => page.url()),
};
`);
  assert.equal(second.value.mode, "shared");
  assert.notEqual(second.value.id, first.value.id);
  assert.deepEqual(second.value.pages, ["about:blank"]);
  assert.equal(hostBrowserSessionCount(), 1);
  assert.equal(launches, 1);

  await runHostEdit("return await host.close();", { id: first.id });
  assert.equal(hostBrowserSessionCount(), 1);
  const after = await runHostEdit(
    `
const page = await host.ns.web.newPage();
await page.goto("about:second");
return { closed: host.ns.web.closed, urls: host.ns.web.pages().map((page) => page.url()) };
`,
    { id: second.id },
  );
  assert.equal(after.value.closed, false);
  assert.equal(after.value.urls.includes("about:second"), true);

  await runHostEdit("return await host.close();", { id: second.id });
  assert.equal(hostBrowserSessionCount(), 0);
});

test("restartIfNoPages replaces an empty shared Camoufox session and invalidates old leases", async () => {
  let launches = 0;
  setHostBrowserLaunchForTest((opts, pwTimeout) => {
    launches += 1;
    return mockLaunch(opts, pwTimeout);
  });
  const first = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
const page = await host.ns.web.newPage();
await page.close();
return { id: host.ns.web.id, pages: host.ns.web.pages().length };
`);
  assert.equal(first.value.pages, 0);
  assert.equal(launches, 1);

  const second = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox", restartIfNoPages: true });
return { id: host.ns.web.id, mode: host.ns.web.mode, closed: host.ns.web.closed };
`);
  assert.equal(launches, 2);
  assert.equal(second.value.mode, "persistent");
  assert.equal(second.value.closed, false);

  const stale = await runHostEdit(`return { closed: host.ns.web.closed };`, { id: first.id });
  assert.equal(stale.value.closed, true, "restarting the empty shared session must retire every old lease");
});

test("an underlying Camoufox disconnect makes old handles closed and the next launch replaces the session", async () => {
  let launches = 0;
  setHostBrowserLaunchForTest((opts, pwTimeout) => {
    launches += 1;
    return mockLaunch(opts, pwTimeout);
  });
  const first = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
host.ns.web.browser.closed = true;
return { closed: host.ns.web.closed };
`);
  assert.equal(first.value.closed, true);
  assert.equal(launches, 1);

  const second = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
return { closed: host.ns.web.closed, mode: host.ns.web.mode };
`);
  assert.equal(launches, 2);
  assert.equal(second.value.closed, false);
  assert.equal(second.value.mode, "persistent");
});

test("shared launch rejects opposite headless on the same profile", async () => {
  setHostBrowserLaunchForTest(mockLaunch);
  const first = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
return { headless: host.ns.web.headless, mode: host.ns.web.mode };
`);
  assert.equal(first.value.headless, true);
  await assert.rejects(
    () =>
      runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox", headless: false });
return host.ns.web.headless;
`),
    /headless false conflicts with live session headless true/,
  );
  const headed = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox", headless: false, user_data_dir: ${JSON.stringify(path.join(os.tmpdir(), "camoufox-headed"))} });
return { headless: host.ns.web.headless, mode: host.ns.web.mode };
`);
  assert.equal(headed.value.headless, false);
  assert.equal(headed.value.mode, "persistent");
});

test("shared launch can explicitly reuse a live Camoufox profile across headless mode preferences", async () => {
  let launches = 0;
  setHostBrowserLaunchForTest((opts, pwTimeout) => {
    launches += 1;
    return mockLaunch(opts, pwTimeout);
  });
  const first = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
return { headless: host.ns.web.headless, mode: host.ns.web.mode };
`);
  assert.equal(first.value.headless, true);
  assert.equal(first.value.mode, "persistent");

  const second = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox", headless: false, reuseExistingMode: true });
return { headless: host.ns.web.headless, mode: host.ns.web.mode };
`);
  assert.equal(second.value.headless, true, "the shared authority keeps the already-running display mode");
  assert.equal(second.value.mode, "shared");
  assert.equal(launches, 1, "mode-tolerant reuse must not launch a competing persistent browser");
});

test("distinct user_data_dir values get separate sessions", async () => {
  let launches = 0;
  setHostBrowserLaunchForTest((opts, pwTimeout) => {
    launches += 1;
    return mockLaunch(opts, pwTimeout);
  });
  const dirA = path.join(os.tmpdir(), "camoufox-reuse-a");
  const dirB = path.join(os.tmpdir(), "camoufox-reuse-b");
  const first = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox", user_data_dir: ${JSON.stringify(dirA)} });
return { mode: host.ns.web.mode, dir: host.ns.web.userDataDir };
`);
  const second = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox", user_data_dir: ${JSON.stringify(dirB)} });
return { mode: host.ns.web.mode, dir: host.ns.web.userDataDir };
`);
  assert.equal(first.value.mode, "persistent");
  assert.equal(second.value.mode, "persistent");
  assert.equal(first.value.dir, path.resolve(dirA));
  assert.equal(second.value.dir, path.resolve(dirB));
  assert.equal(hostBrowserSessionCount(), 2);
  assert.equal(launches, 2);
});

test("Chrome launch uses the generic Playwright browser surface", async () => {
  setHostBrowserLaunchForTest(mockLaunch);
  const result = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "chrome" });
const page = await host.ns.web.newPage();
await page.goto("about:chrome");
return {
  engine: host.ns.web.engine,
  mode: host.ns.web.mode,
  dir: host.ns.web.userDataDir,
  pages: host.ns.web.pages().map((item) => item.url()),
};
`);
  assert.equal(result.value.engine, "chrome");
  assert.equal(result.value.mode, "persistent");
  assert.equal(result.value.dir, DEFAULT_CHROME_PROFILE_DIR);
  assert.deepEqual(result.value.pages, ["about:chrome"]);
});

test("same user_data_dir does not share sessions across Chrome and Camoufox", async () => {
  let launches = 0;
  setHostBrowserLaunchForTest((opts, pwTimeout) => {
    launches += 1;
    return mockLaunch(opts, pwTimeout);
  });
  const sharedDir = path.join(os.tmpdir(), "cross-engine-browser-profile");
  const camoufox = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox", user_data_dir: ${JSON.stringify(sharedDir)} });
return { engine: host.ns.web.engine, mode: host.ns.web.mode };
`);
  const chrome = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "chrome", user_data_dir: ${JSON.stringify(sharedDir)} });
return { engine: host.ns.web.engine, mode: host.ns.web.mode };
`);
  assert.deepEqual(camoufox.value, { engine: "camoufox", mode: "persistent" });
  assert.deepEqual(chrome.value, { engine: "chrome", mode: "persistent" });
  assert.equal(hostBrowserSessionCount(), 2);
  assert.equal(launches, 2);
});

test("host.browser.launch rejects unknown engines", async () => {
  setHostBrowserLaunchForTest(mockLaunch);
  await assert.rejects(
    () => runHostEdit(`return await host.browser.launch({ engine: "chromium" });`),
    /engine "chromium" is not supported/,
  );
});

test("camoufox launch screenshot observe", async (t) => {
  if (!isCamoufoxInstalled()) {
    t.skip("Camoufox binary not installed; run npx camoufox-js fetch");
    return;
  }
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "camoufox-profile-"));
  t.after(async () => {
    await closeAllHostSessions("test profile cleanup");
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  const result = await runHostEdit(
    `
host.ns.web = await host.browser.launch({
  engine: "camoufox",
  headless: true,
  user_data_dir: ${JSON.stringify(profileDir)},
});
const page = host.ns.web.pages()[0] ?? await host.ns.web.newPage();
await page.goto("about:blank");
const image = await host.observe.image(await page.screenshot());
return { title: await page.title(), url: page.url(), image, userDataDir: host.ns.web.userDataDir };
`,
    { timeoutMs: 30_000 },
  );
  assert.equal(result.value.url, "about:blank");
  assert.equal(result.value.userDataDir, path.resolve(profileDir));
  assert.equal(result.value.image.observe, "image");
  assert.equal(result.value.image.mimeType, "image/png");
  assert.ok(result.value.image.bytes > 0);
  assert.equal(hostBrowserSessionCount(), 1);
});
