import assert from "node:assert/strict";
import test from "node:test";
import { closeAllHostSessions, runHostEdit } from "../runtime.mjs";
import { startFakeCdpServer } from "../testing/fake-cdp-server.mjs";

test("CDP humanizer is on by default and can be switched per flow or dispatch", async () => {
  const messages = [];
  const fake = await startFakeCdpServer({
    onMessage(ws, msg) {
      messages.push(msg);
      ws.send({ id: msg.id, result: {} });
    },
  });
  try {
    const first = await runHostEdit(
      "host.ns.page = await host.cdp.attach({httpUrl:" + JSON.stringify(fake.httpUrl) + ", index:0});" +
      'await host.ns.page.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:240,y:180}); return host.humanize;'
    );
    assert.equal(first.value, true);
    assert.ok(messages.length > 1);
    assert.deepEqual(messages.at(-1).params, { type: "mouseMoved", x: 240, y: 180 });
    messages.length = 0;
    await runHostEdit(
      'host.humanize=false; await host.ns.page.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:20,y:30});',
      { id: first.id }
    );
    assert.equal(messages.length, 1);
    messages.length = 0;
    const next = await runHostEdit(
      'await host.ns.page.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:80,y:100}); return host.humanize;',
      { id: first.id }
    );
    assert.equal(next.value, false);
    assert.equal(messages.length, 1);
    assert.equal((await runHostEdit("return host.humanize")).value, true);
    messages.length = 0;
    await runHostEdit(
      'host.humanize=true; await host.ns.page.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:90,y:90},{humanize:false});' +
      'await host.ns.page.send("Input.dispatchMouseEvent",{type:"mouseWheel",x:90,y:90,deltaX:45,deltaY:120});',
      { id: first.id }
    );
    assert.equal(messages.filter(m => m.params.type === "mouseMoved").length, 1);
    const wheel = messages.filter(m => m.params.type === "mouseWheel");
    assert.ok(wheel.length > 1);
    assert.ok(Math.abs(wheel.reduce((n, m) => n + m.params.deltaX, 0) - 45) < 1e-6);
    assert.ok(Math.abs(wheel.reduce((n, m) => n + m.params.deltaY, 0) - 120) < 1e-6);
  } finally {
    await closeAllHostSessions("test done");
    await fake.close();
  }
});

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

test("host.cdp.attach uses ID precedence and indexes the filtered URL and type matches", async () => {
  const fake = await startFakeCdpServer({
    pages: [
      { id: "worker-1", type: "service_worker", title: "Worker", url: "https://other.test/sw" },
      { id: "page-1", type: "page", title: "A", url: "https://example.com/" },
      { id: "page-2", type: "page", title: "B", url: "https://other.test/docs" },
    ],
  });
  try {
    const result = await runHostEdit(`
const httpUrl = ${JSON.stringify(fake.httpUrl)};
const targets = await host.cdp.list({ httpUrl });
const byId = await host.cdp.attach({ httpUrl, id: "page-1", type: "service_worker", url: "missing" });
const byIndex = await host.cdp.attach({ httpUrl, type: "page", index: 1 });
const byUrl = await host.cdp.attach({ httpUrl, url: "other.test", type: "page" });
let missing = "";
let many = "";
let bare = "";
try { await host.cdp.attach({ httpUrl }); } catch (error) { missing = error.message; }
try { await host.cdp.attach({ httpUrl, url: "other.test" }); } catch (error) { many = error.message; }
try { await host.cdp.attach("https://other.test/docs"); } catch (error) { bare = error.message; }
return { rawSecond: targets[1].id, byId: byId.url, byIndex: byIndex.url, byUrl: byUrl.url, missing, many, bare };
`);
    assert.equal(result.value.rawSecond, "page-1");
    assert.equal(result.value.byId, "https://example.com/");
    assert.equal(result.value.byIndex, "https://other.test/docs");
    assert.equal(result.value.byUrl, "https://other.test/docs");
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

test("host.cdp reports HOST_CDP_UNAVAILABLE when no browser listens on the port", async () => {
  const net = await import("node:net");
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const { listHostCdpTargets } = await import("./cdp.mjs");
  await assert.rejects(() => listHostCdpTargets({ port }), (error) => error.code === "HOST_CDP_UNAVAILABLE" && /docs\/agent-setup\/cdp\.md/.test(error.message));
});
