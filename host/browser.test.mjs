import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_CAMOUFOX_PROFILE_DIR,
  hostBrowserSessionCount,
  isCamoufoxInstalled,
  playwrightJsonStub,
  playwrightTimeoutForDeadline,
  resolveCamoufoxProfileDir,
  setHostBrowserLaunchForTest,
} from "./browser.mjs";
import { freezeJsonValue } from "./observe.mjs";
import { closeAllHostSessions, runHostEdit } from "./runtime.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

class Page {
  constructor(url = "about:blank") {
    this._url = url;
    this.child = this;
  }
  url() {
    return this._url;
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
      const page = new Page();
      pages.push(page);
      return page;
    },
    pages() {
      return pages.slice();
    },
  };
  const browser = {
    closed: false,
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

test("resolveCamoufoxProfileDir defaults to the fixed main profile", () => {
  assert.equal(resolveCamoufoxProfileDir(), DEFAULT_CAMOUFOX_PROFILE_DIR);
  const custom = path.join(os.tmpdir(), "camoufox-alt");
  assert.equal(resolveCamoufoxProfileDir({ user_data_dir: custom }), path.resolve(custom));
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
  timeout: host.ns.web.context.defaultTimeout,
  navTimeout: host.ns.web.context.defaultNavigationTimeout,
};
`);
  assert.match(hung.value.id, /^b[0-9a-f]{8}$/);
  assert.equal(hung.value.engine, "camoufox");
  assert.equal(hung.value.userDataDir, DEFAULT_CAMOUFOX_PROFILE_DIR);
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
