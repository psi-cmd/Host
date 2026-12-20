import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  adoptLegacyProfile,
  BROWSER_PROFILES_DIR,
  DEFAULT_CAMOUFOX_PROFILE_DIR,
  DEFAULT_CHROME_PROFILE_DIR,
  hostBrowserSessionCount,
  isCamoufoxInstalled,
  launchHostBrowser,
  playwrightJsonStub,
  playwrightTimeoutForDeadline,
  playwrightLaunchTimeoutForDeadline,
  MIN_PLAYWRIGHT_LAUNCH_TIMEOUT_MS,
  resolveBrowserProfileDir,
  resolveCamoufoxProfileDir,
  camoufoxHeadless,
  setHostBrowserLaunchForTest,
  BROWSER_RESTARTED_CODE,
  BROWSER_RESTARTED_MESSAGE,
} from "./browser.mjs";
import { hostCachePath } from "../cache-paths.mjs";
import { freezeJsonValue } from "../observe.mjs";
import { closeAllHostSessions, runHostEdit } from "../runtime.mjs";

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
    if (this._closed) throw new Error(this._closeReason || "Target page, context or browser has been closed");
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
    async close({ reason } = {}) {
      for (const page of pages.splice(0)) {
        page._closeReason = reason;
        page._closed = true;
      }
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

test("default profiles live in the deployment cache; names, relative paths and ~ resolve predictably", () => {
  assert.equal(BROWSER_PROFILES_DIR, hostCachePath("browser-profiles"));
  assert.equal(DEFAULT_CAMOUFOX_PROFILE_DIR, path.join(BROWSER_PROFILES_DIR, "camoufox", "main"));
  assert.equal(DEFAULT_CHROME_PROFILE_DIR, path.join(BROWSER_PROFILES_DIR, "chrome", "main"));
  // Independent of the Host process's working directory.
  assert.equal(resolveCamoufoxProfileDir({ userDataDir: "work" }), path.join(BROWSER_PROFILES_DIR, "camoufox", "work"));
  assert.equal(resolveBrowserProfileDir("chrome", { userDataDir: "a/b" }), path.join(BROWSER_PROFILES_DIR, "chrome", "a", "b"));
  assert.equal(resolveBrowserProfileDir("chrome", { userDataDir: "~/.cache/chrome-cdp" }), path.join(os.homedir(), ".cache", "chrome-cdp"));
});

test("adoptLegacyProfile moves an old default profile once and never overwrites", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-profile-move-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, "home", "camoufox-profiles", "main");
  const target = path.join(dir, "deploy", "browser-profiles", "camoufox", "main");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "cookies.sqlite"), "logins");
  const lines = [];
  assert.equal(adoptLegacyProfile(target, legacy, (line) => lines.push(line)), target);
  assert.equal(fs.readFileSync(path.join(target, "cookies.sqlite"), "utf8"), "logins");
  assert.equal(fs.existsSync(legacy), false);
  assert.match(lines[0], /moved the browser profile/);

  // An existing target is never replaced, even if an old profile reappears.
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "cookies.sqlite"), "older");
  assert.equal(adoptLegacyProfile(target, legacy, (line) => lines.push(line)), target);
  assert.equal(fs.readFileSync(path.join(target, "cookies.sqlite"), "utf8"), "logins");
  assert.equal(lines.length, 1);
});

test("adoptLegacyProfile keeps using the old profile when the move fails", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-profile-stay-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, "old");
  fs.mkdirSync(legacy);
  // The target's parent is a file, so the move cannot happen.
  fs.writeFileSync(path.join(dir, "blocker"), "");
  const lines = [];
  assert.equal(adoptLegacyProfile(path.join(dir, "blocker", "main"), legacy, (line) => lines.push(line)), legacy);
  assert.ok(fs.existsSync(legacy));
  assert.match(lines[0], /could not move .* using it where it is/);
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

test("short foreground wait does not shorten the Camoufox launch window", async () => {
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
  assert.equal(result.value.timeout, playwrightLaunchTimeoutForDeadline(25_000));
  assert.equal(result.value.navTimeout, playwrightLaunchTimeoutForDeadline(25_000));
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

test("restartIfNoPages restarts an empty shared Camoufox session in place", async () => {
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
  assert.equal(second.value.mode, "shared");
  assert.equal(second.value.closed, false);

  const old = await runHostEdit(`return { closed: host.ns.web.closed, generation: host.ns.web.generation };`, { id: first.id });
  assert.deepEqual(old.value, { closed: false, generation: 2 }, "the old handle follows the restarted browser");
});

test("an underlying Camoufox disconnect closes handles until the next launch restarts the session in place", async () => {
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
  assert.equal(second.value.mode, "shared");
  const old = await runHostEdit(`return host.ns.web.closed;`, { id: first.id });
  assert.equal(old.value, false);
});

test("newPage revives a browser that died underneath its handle", async () => {
  let launches = 0;
  setHostBrowserLaunchForTest((opts, pwTimeout) => {
    launches += 1;
    return mockLaunch(opts, pwTimeout);
  });
  const result = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
host.ns.web.browser.closed = true;
const page = await host.ns.web.newPage();
return { closed: host.ns.web.closed, generation: host.ns.web.generation, page: !page.isClosed() };
`);
  assert.deepEqual(result.value, { closed: false, generation: 2, page: true });
  assert.equal(launches, 2);
});

test("switchMode restarts a shared profile headed in place with the Host close reason", async () => {
  const modes = [];
  setHostBrowserLaunchForTest((opts, pwTimeout) => {
    modes.push(opts.headless);
    return mockLaunch(opts, pwTimeout);
  });
  const holder = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
host.ns.page = await host.ns.web.newPage();
return host.ns.web.headless;
`);
  assert.equal(holder.value, true);

  const login = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "camoufox", headless: false, switchMode: true });
return { headless: host.ns.web.headless, generation: host.ns.web.generation, mode: host.ns.web.mode };
`);
  assert.deepEqual(login.value, { headless: false, generation: 2, mode: "shared" });
  assert.deepEqual(modes, [true, false]);

  const follow = await runHostEdit(`
let code = "";
try { await host.ns.page.title(); } catch (error) { code = error.message; }
const fresh = await host.ns.web.newPage();
return { headless: host.ns.web.headless, closed: host.ns.web.closed, oldPageError: code, fresh: !fresh.isClosed() };
`, { id: holder.id });
  assert.equal(follow.value.headless, false, "the holder's handle sees the headed browser");
  assert.equal(follow.value.closed, false);
  assert.equal(follow.value.fresh, true);
  assert.equal(follow.value.oldPageError, BROWSER_RESTARTED_MESSAGE);

  const back = await runHostEdit(`await host.ns.web.setHeadless(true); return { headless: host.ns.web.headless, generation: host.ns.web.generation };`, { id: holder.id });
  assert.deepEqual(back.value, { headless: true, generation: 3 });
  assert.deepEqual(modes, [true, false, true]);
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

test("real Chrome reports restart closure on old targets and preserves manual close errors", { timeout: 60_000 }, async (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-chrome-restart-"));
  t.after(async () => {
    await closeAllHostSessions("test profile cleanup");
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
  });
  let first;
  try {
    first = await runHostEdit(`
host.ns.web = await host.browser.launch({ engine: "chrome", userDataDir: ${JSON.stringify(profileDir)} });
host.ns.page = await host.ns.web.newPage();
await host.ns.page.setContent("<title>before restart</title><p>old</p>");
host.ns.frame = host.ns.page.mainFrame();
host.ns.locator = host.ns.page.locator("p");
host.ns.manualPage = await host.ns.web.context.newPage();
await host.ns.manualPage.close();
return { title: await host.ns.page.title(), native: host.ns.web.context.pages().includes(host.ns.page) };
`, { timeoutMs: 30_000 });
  } catch (error) {
    if (error.code !== "HOST_BROWSER_UNAVAILABLE" || !/Install Google Chrome/.test(error.message)) throw error;
    t.skip("Google Chrome is not installed");
    return;
  }
  assert.deepEqual(first.value, { title: "before restart", native: true });

  const follow = await runHostEdit(`
const outcome = async action => {
  try { await action(); return null; }
  catch (error) { return { code: error.code ?? null, cause: error.cause?.constructor.name, message: error.message }; }
};
const waiting = outcome(() => host.ns.page.waitForEvent("response", { timeout: 10_000 }));
await host.ns.web.restart();
const fresh = await host.ns.web.newPage();
await fresh.setContent("<title>after restart</title>");
return {
  generation: host.ns.web.generation,
  freshTitle: await fresh.title(),
  waiting: await waiting,
  oldPage: await outcome(() => host.ns.page.title()),
  oldFrame: await outcome(() => host.ns.frame.title()),
  oldLocator: await outcome(() => host.ns.locator.textContent()),
  manual: await outcome(() => host.ns.manualPage.title()),
};
`, { id: first.id, timeoutMs: 30_000 });
  assert.equal(follow.value.generation, 2);
  assert.equal(follow.value.freshTitle, "after restart");
  for (const [key, api] of [["waiting", "page.waitForEvent"], ["oldPage", "page.title"], ["oldFrame", "frame.title"], ["oldLocator", "locator.textContent"]]) {
    assert.equal(follow.value[key].code, BROWSER_RESTARTED_CODE, key);
    assert.equal(follow.value[key].cause, "TargetClosedError", key);
    assert.equal(follow.value[key].message, `${api}: ${BROWSER_RESTARTED_MESSAGE}`, key);
  }
  assert.equal(follow.value.manual.code, null);
  assert.equal(follow.value.manual.message, "page.title: Target page, context or browser has been closed");
  await assert.rejects(runHostEdit(`return await host.ns.page.title();`, { id: first.id }), {
    code: BROWSER_RESTARTED_CODE,
  });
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

test("camoufox Myuri input preserves locator clicks and switches on retained pages", async (t) => {
  if (!isCamoufoxInstalled()) {
    t.skip("Camoufox binary not installed");
    return;
  }
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "camoufox-humanizer-"));
  t.after(async () => {
    await closeAllHostSessions("test profile cleanup");
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  const first = await runHostEdit(
    'host.ns.web=await host.browser.launch({engine:"camoufox",headless:true,user_data_dir:' +
    JSON.stringify(profileDir) +
    '}); const p=host.ns.web.pages()[0] ?? await host.ns.web.newPage();' +
    'await p.setContent(\'<button style="position:absolute;left:250px;top:150px;width:100px;height:50px">Click</button><input>\');' +
    'await p.evaluate(()=>{window.events=[]; for(const type of ["mousemove","mousedown","mouseup","click"]) document.addEventListener(type,e=>window.events.push({type,x:e.clientX,y:e.clientY}));});' +
    'host.humanize=false; await p.mouse.move(20,20); await p.waitForTimeout(100); await p.evaluate(()=>window.events=[]);' +
    'host.humanize=true; await p.locator("button").click(); await p.waitForTimeout(100);' +
    'const events=await p.evaluate(()=>window.events); await p.locator("input").focus(); await p.keyboard.type("Ab! 中文");' +
    'return {events,text:await p.locator("input").inputValue()};',
    { timeoutMs: 30_000 }
  );
  assert.ok(first.value.events.filter(e => e.type === "mousemove").length > 1);
  assert.equal(first.value.events.filter(e => e.type === "click").length, 1);
  const click = first.value.events.find(e => e.type === "click");
  assert.ok(click.x >= 250 && click.x <= 350 && click.y >= 150 && click.y <= 200);
  assert.equal(first.value.text, "Ab! 中文");
  const second = await runHostEdit(
    'host.humanize=false; const p=host.ns.web.pages()[0]; await p.evaluate(()=>window.events=[]);' +
    'await p.mouse.move(40,40); await p.waitForTimeout(100); return await p.evaluate(()=>window.events);',
    { id: first.id }
  );
  assert.equal(second.value.filter(e => e.type === "mousemove").length, 1);
  assert.deepEqual(second.value.at(-1), { type: "mousemove", x: 40, y: 40 });
});

test("browser launch distinguishes missing dependencies from ordinary launch failures", async () => {
  for (const [cause, remedy] of [
    [new Error("Chromium distribution 'chrome' is not found at /chrome"), /Install Google Chrome/],
    [Object.assign(new Error("Cannot find package 'playwright-core'"), { code: "ERR_MODULE_NOT_FOUND" }), /npm install/],
    [new Error("Profile already in use"), null],
  ]) {
    setHostBrowserLaunchForTest(async () => { throw cause; });
    await assert.rejects(launchHostBrowser({ engine: "chrome" }), (error) => {
      if (!remedy) return error === cause;
      assert.equal(error.code, "HOST_BROWSER_UNAVAILABLE");
      assert.equal(error.cause, cause);
      assert.match(error.message, remedy);
      return true;
    });
  }
});

test("a missing Camoufox browser fails with HOST_BROWSER_UNAVAILABLE and the fetch command", async (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "host-camoufox-missing-"));
  const previous = process.env.CAMOUFOX_INSTALL_DIR;
  process.env.CAMOUFOX_INSTALL_DIR = empty;
  t.after(async () => {
    await closeAllHostSessions("test done");
    if (previous === undefined) delete process.env.CAMOUFOX_INSTALL_DIR;
    else process.env.CAMOUFOX_INSTALL_DIR = previous;
    fs.rmSync(empty, { recursive: true, force: true });
  });
  await assert.rejects(
    () => runHostEdit(`return await host.browser.launch({ engine: "camoufox", userDataDir: ${JSON.stringify(path.join(empty, "profile"))} });`),
    (error) => error.code === "HOST_BROWSER_UNAVAILABLE" && /npm run browser:camoufox/.test(error.message),
  );
});
