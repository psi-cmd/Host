import assert from "node:assert/strict";
import test from "node:test";
import { closeAllHostSessions, runHostEdit } from "./runtime.mjs";
import { startFakeCdpServer } from "../test/gateway/fixtures/fake-cdp-server.mjs";

test("host.cdp lists, attaches, evals, and keeps hung sessions across applies", async () => {
  const fake = await startFakeCdpServer();
  try {
    const first = await runHostEdit(`
const httpUrl = ${JSON.stringify(fake.httpUrl)};
const tabs = await host.cdp.list({ httpUrl });
const dropped = await host.cdp.attach({ httpUrl, index: 0 });
const fromDrop = await dropped.eval("1+1");
host.ns.page = await host.cdp.attach({ httpUrl, pageId: tabs[0].id });
const href = await host.ns.page.eval("location.href");
return {
  tabId: tabs[0].id,
  dropValue: fromDrop.result.value,
  pageId: host.ns.page.id,
  href: href.result.value,
};
`);
    assert.equal(first.value.tabId, "page-1");
    assert.equal(first.value.dropValue, "1+1");
    assert.match(first.value.pageId, /^d[0-9a-f]{8}$/);
    assert.equal(first.value.href, "location.href");

    const second = await runHostEdit(
      `
const again = await host.ns.page.eval("document.title");
const unread = host.ns.page.readEvents();
return { closed: host.ns.page.closed, title: again.result.value, events: unread.events.map((e) => e.method) };
`,
      { id: first.id },
    );
    assert.equal(second.value.closed, false);
    assert.equal(second.value.title, "document.title");
    assert.ok(second.value.events.includes("Runtime.consoleAPICalled"));
  } finally {
    await closeAllHostSessions("test done");
    await fake.close();
  }
});

test("unhung host.cdp.attach closes when the apply returns", async () => {
  const fake = await startFakeCdpServer();
  try {
    const first = await runHostEdit(`
const httpUrl = ${JSON.stringify(fake.httpUrl)};
const page = await host.cdp.attach({ httpUrl, index: 0 });
return { id: page.id };
`);
    const second = await runHostEdit(
      `return { type: typeof host.ns.page, listed: host.list().map((item) => item.id) };`,
      { id: first.id },
    );
    assert.equal(second.value.type, "undefined");
  } finally {
    await closeAllHostSessions("test done");
    await fake.close();
  }
});

test("host.cdp.attach matches a unique url substring", async () => {
  const fake = await startFakeCdpServer({
    pages: [
      { id: "page-1", type: "page", title: "A", url: "https://example.com/" },
      { id: "page-2", type: "page", title: "B", url: "https://other.test/docs" },
    ],
  });
  try {
    const result = await runHostEdit(`
const httpUrl = ${JSON.stringify(fake.httpUrl)};
host.ns.page = await host.cdp.attach({ httpUrl, url: "other.test" });
let missing = "";
let many = "";
let bare = "";
try { await host.cdp.attach({ httpUrl }); } catch (error) { missing = error.message; }
try { await host.cdp.attach({ httpUrl, url: "https://" }); } catch (error) { many = error.message; }
try { await host.cdp.attach("https://other.test/docs"); } catch (error) { bare = error.message; }
return { url: host.ns.page.url, missing, many, bare };
`);
    assert.equal(result.value.url, "https://other.test/docs");
    assert.match(result.value.missing, /index, pageId, or url/);
    assert.match(result.value.many, /matched 2 targets/);
    assert.match(result.value.bare, /index, pageId, or url/);
  } finally {
    await closeAllHostSessions("test done");
    await fake.close();
  }
});

test("host.cdp.newPage attaches the created target; attach requires a selector", async () => {
  const fake = await startFakeCdpServer();
  try {
    const result = await runHostEdit(`
const httpUrl = ${JSON.stringify(fake.httpUrl)};
host.ns.page = await host.cdp.newPage("https://example.com/new", { httpUrl });
const href = await host.ns.page.eval("location.href");
let missing = "";
try { await host.cdp.attach({ httpUrl }); } catch (error) { missing = error.message; }
return { href: href.result.value, url: host.ns.page.url, missing };
`);
    assert.equal(result.value.href, "location.href");
    assert.equal(result.value.url, "https://example.com/new");
    assert.match(result.value.missing, /index, pageId, or url/);
  } finally {
    await closeAllHostSessions("test done");
    await fake.close();
  }
});

test("host.close drops hung CDP handles", async () => {
  const fake = await startFakeCdpServer();
  try {
    const first = await runHostEdit(`
const httpUrl = ${JSON.stringify(fake.httpUrl)};
host.ns.page = await host.cdp.attach({ httpUrl, index: 0 });
await host.close();
return { id: host.id };
`);
    const second = await runHostEdit(`return { hasPage: typeof host.ns.page !== "undefined" };`, { id: first.id });
    assert.equal(second.value.hasPage, false);
  } finally {
    await closeAllHostSessions("test done");
    await fake.close();
  }
});
