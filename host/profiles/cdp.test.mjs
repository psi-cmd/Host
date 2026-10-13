import assert from "node:assert/strict";
import test from "node:test";
import { closeAllHostSessions, runHostEdit } from "../runtime.mjs";
import { startFakeCdpServer } from "../../test/gateway/fixtures/fake-cdp-server.mjs";
import { PROFILE_HELPERS } from "./helpers.mjs";

test("CDP helper only accepts attached Host CDP handles", () => {
  assert.throws(() => PROFILE_HELPERS.cdp.page({ eval() {} }), /requires a host.cdp.attach\/newPage handle/);
});

test("CDP page adapter supports run, console and multi-line bang across applies", async () => {
  const evaluations = [];
  const fake = await startFakeCdpServer({
    onMessage(ws, msg) {
      if (msg.method === "Runtime.evaluate") {
        evaluations.push(msg.params);
        ws.send({ id: msg.id, result: { result: { type: "string", value: msg.params.expression } } });
      } else {
        ws.send({ id: msg.id, result: {} });
      }
    },
  });
  try {
    const first = await runHostEdit(`
host.ns.page = await host.cdp.attach({ httpUrl: ${JSON.stringify(fake.httpUrl)}, index: 0 });
const info = host.profiles.register("cdp-page-test", host.profiles.helpers.cdp.page(host.ns.page));
host.ns.pageConsole = await host.open({ on: "cdp-page-test" });
const run = await host.run({ on: "cdp-page-test" }, "document.title");
return { info, value: run.value, stdout: run.stdout, status: run.status, pageClosed: host.ns.page.closed };
`);
    assert.deepEqual(first.value.info.capabilities, ["run", "console"]);
    assert.equal(first.value.value, "document.title");
    assert.equal(first.value.stdout, "document.title");
    assert.equal(first.value.status, 0);
    assert.equal(first.value.pageClosed, false);

    const script = [
      "! host.ns.pageConsole result",
      "(() => {",
      "  const buttons = document.querySelectorAll('button');",
      "  return buttons.length;",
      "})()",
      "! <EOF>",
      "return { value: result.value, status: result.status, pageClosed: host.ns.page.closed };",
    ].join("\n");
    const second = await runHostEdit(script, { id: first.id });
    assert.match(second.value.value, /document.querySelectorAll/);
    assert.equal(second.value.status, 0);
    assert.equal(second.value.pageClosed, false);
    assert.ok(evaluations.every((params) => params.replMode && params.awaitPromise && params.returnByValue));

    const third = await runHostEdit(`
await host.ns.pageConsole.close();
const pageOpen = !host.ns.page.closed;
await host.ns.page.close();
const result = await host.run({ on: "cdp-page-test" }, "1+1");
return { pageOpen, error: result.error?.message, status: result.status };
`, { id: first.id });
    assert.equal(third.value.pageOpen, true);
    assert.match(third.value.error, /is closed/);
  } finally {
    await closeAllHostSessions("test done");
    await fake.close();
  }
});

test("CDP runtime exceptions become failed profile run results", async () => {
  const fake = await startFakeCdpServer({
    onMessage(ws, msg) {
      ws.send({ id: msg.id, result: { result: { type: "object", subtype: "error" }, exceptionDetails: {
        text: "Uncaught",
        exception: { description: "Error: boom" },
      } } });
    },
  });
  try {
    const result = await runHostEdit(`
host.ns.page = await host.cdp.attach({ httpUrl: ${JSON.stringify(fake.httpUrl)}, index: 0 });
host.profiles.register("cdp-error-test", host.profiles.helpers.cdp.page(host.ns.page));
const run = await host.run({ on: "cdp-error-test" }, "throw new Error('boom')");
return { status: run.status, stderr: run.stderr, error: run.error?.message };
`);
    assert.equal(result.value.status, 1);
    assert.equal(result.value.stderr, "Error: boom");
    assert.equal(result.value.error, "Error: boom");
  } finally {
    await closeAllHostSessions("test done");
    await fake.close();
  }
});
