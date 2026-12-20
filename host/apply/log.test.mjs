import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildHostApplyEntry,
  buildHostReadmeEntry,
  flushHostApplyLog,
  listHostApis,
  listHostApplyLogArchives,
  logHostApply,
  logHostReadme,
  previewText,
  readLastHostApplyAt,
  sourceSha256,
} from "./log.mjs";
import { handleHostApplyTool, handleReadmeFirstTool, resolveReadmeFirst } from "../mcp.mjs";
import { closeAllHostSessions, runHostEdit } from "../runtime.mjs";
import { missingRequirement } from "../testing/requirements.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8").trim();
  if (!text) return [];
  return text.split(/\n/).map((line) => JSON.parse(line));
}

let logDir = "";
let logFile = "";
let prevFile;
let prevEnabled;
let prevChars;
let prevMailStoreFile;

test.beforeEach(() => {
  prevFile = process.env.HOST_APPLY_LOG_FILE;
  prevEnabled = process.env.HOST_APPLY_LOG_ENABLED;
  prevChars = process.env.HOST_APPLY_LOG_VALUE_CHARS;
  prevMailStoreFile = process.env.HOST_MAIL_STORE_FILE;
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-apply-"));
  logFile = path.join(logDir, "history.jsonl");
  process.env.HOST_APPLY_LOG_FILE = logFile;
  process.env.HOST_MAIL_STORE_FILE = path.join(logDir, "mail.jsonl");
  delete process.env.HOST_APPLY_LOG_ENABLED;
  delete process.env.HOST_APPLY_LOG_VALUE_CHARS;
});

test.afterEach(async () => {
  await flushHostApplyLog();
  await closeAllHostSessions("test done");
  if (logDir) fs.rmSync(logDir, { recursive: true, force: true });
  logDir = "";
  logFile = "";
  if (prevFile === undefined) delete process.env.HOST_APPLY_LOG_FILE;
  else process.env.HOST_APPLY_LOG_FILE = prevFile;
  if (prevEnabled === undefined) delete process.env.HOST_APPLY_LOG_ENABLED;
  else process.env.HOST_APPLY_LOG_ENABLED = prevEnabled;
  if (prevChars === undefined) delete process.env.HOST_APPLY_LOG_VALUE_CHARS;
  else process.env.HOST_APPLY_LOG_VALUE_CHARS = prevChars;
  if (prevMailStoreFile === undefined) delete process.env.HOST_MAIL_STORE_FILE;
  else process.env.HOST_MAIL_STORE_FILE = prevMailStoreFile;
});

test("listHostApis tags cheap host surfaces without parsing JS", () => {
  assert.deepEqual(
    listHostApis(`
host.ns.web = await host.browser.launch({ engine: "camoufox" });
host.ns.native = await host.frida.attach("target.exe");
await host.run("echo hi");
return await host.observe.image(buf);
`),
    ["run", "browser", "frida", "observe", "ns"],
  );
});

test("listHostApis tags String.prototype.seek usage", () => {
  assert.deepEqual(listHostApis('return result.stdout.seek(["error", /failed/i]);'), ["seek"]);
});

test("listHostApis indexes native GUI surfaces", () => {
  assert.deepEqual(listHostApis("await host.gui.windows(); await host.desktop.windows();"), ["gui", "desktop"]);
});

test("listHostApis tags peer message sends", () => {
  assert.deepEqual(listHostApis('return host.message("h1234abcd", "peer note");'), ["message"]);
});

test("listHostApis classifies bang cells while logs keep raw source and hash", () => {
  const source = [
    "! windows-bash run shot",
    "echo `raw` ${HOME}",
    "! <EOF>",
    "! windows-bash console host.ns.dev",
    "pwd",
    "! <EOF>",
    "! windows-bash write raw.txt",
    "body",
    "! <EOF>",
    "! windows-bash patch",
    "*** Begin Patch",
    "*** End Patch",
    "! <EOF>",
  ].join("\n");
  assert.deepEqual(listHostApis(source), ["run", "write", "patch", "ns"]);
  const entry = buildHostApplyEntry({ source, result: { id: "hbang", value: null } });
  assert.equal(entry.source, source);
  assert.equal(entry.sourceSha256, sourceSha256(source));
  assert.deepEqual(entry.apis, ["run", "write", "patch", "ns"]);
});

test("previewText truncates and keeps the original char count", () => {
  assert.deepEqual(previewText("abcd", 3), { chars: 4, truncated: true, text: "abc" });
  assert.deepEqual(previewText("ab", 8), { chars: 2, truncated: false, text: "ab" });
});

test("buildHostApplyEntry keeps full source and truncates value", () => {
  const source = "return { n: 1 };";
  const entry = buildHostApplyEntry({
    source,
    idAllocated: true,
    timeoutMs: 25_000,
    ms: 12,
    result: {
      id: "hdeadbeef",
      value: { blob: "x".repeat(50) },
      mail: [{ from: "hpeer0001", text: "peer correction" }],
      logs: ["hello"],
      observe: [{ mimeType: "image/png", bytes: 67 }],
    },
    valueChars: 20,
  });
  assert.equal(entry.event, "host_apply");
  assert.equal(entry.ok, true);
  assert.equal(entry.error, null);
  assert.equal(entry.source, source);
  assert.equal(entry.sourceSha256, sourceSha256(source));
  assert.equal(entry.sourceSha256, crypto.createHash("sha256").update(source, "utf8").digest("hex"));
  assert.equal(entry.value.truncated, true);
  assert.equal(entry.value.text.length, 20);
  assert.ok(entry.value.chars > 20);
  assert.deepEqual(entry.mail, [{ from: "hpeer0001", text: { chars: 15, truncated: false, text: "peer correction" } }]);
  assert.equal(entry.logs.text, "hello");
  assert.deepEqual(entry.observe, [{ mimeType: "image/png", bytes: 67 }]);
  assert.equal(JSON.stringify(entry).includes("iVBORw0KGgo"), false);
});

test("buildHostApplyEntry records failures without a value", () => {
  const error = new Error("host apply deadline exceeded after 200ms");
  error.sessionId = "hdeadbeef";
  error.hostTraceback = "op[1] host.write(\"a.txt\", <string 999 chars>) -> ok [2ms]\nhost_apply -> ERROR Error: deadline";
  const entry = buildHostApplyEntry({
    source: "await host.run('sleep 5')",
    idAllocated: false,
    ms: 201,
    error,
  });
  assert.equal(entry.ok, false);
  assert.equal(entry.id, "hdeadbeef");
  assert.match(entry.error, /deadline exceeded/);
  assert.equal(entry.value, undefined);
  assert.deepEqual(entry.apis, ["run"]);
  assert.equal(entry.traceback, error.hostTraceback);
});

test("README and apply log entries carry protocol receipt telemetry", () => {
  const readme = buildHostReadmeEntry({
    id: "hreadme01",
    full: false,
    effectiveManualSha256: "abc123",
  });
  assert.equal(readme.event, "README_FIRST");
  assert.equal(readme.mode, "pinned");
  assert.equal(readme.effectiveManualSha256, "abc123");

  const apply = buildHostApplyEntry({
    source: "return true;",
    result: { id: "hreadme01", value: true },
    readmeReceipt: "stale",
    effectiveManualSha256: "newhash",
    receiptManualSha256: "oldhash",
  });
  assert.equal(apply.readmeReceipt, "stale");
  assert.equal(apply.effectiveManualSha256, "newhash");
  assert.equal(apply.receiptManualSha256, "oldhash");
});

test("README_FIRST logging and later host_apply share the current manual receipt", async () => {
  const readmeResult = await handleReadmeFirstTool();
  const readmePayload = readmeResult.content[0].text;
  const flowId = readmePayload.match(/Host flow id: (\S+)/)?.[1];
  assert.ok(flowId);

  const applied = await handleHostApplyTool({ id: flowId, edit: "return host.id;" });
  assert.equal(applied.isError, undefined);
  await flushHostApplyLog();

  const rows = readJsonl(logFile);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].event, "README_FIRST");
  assert.equal(rows[0].id, flowId);
  assert.equal(rows[0].mode, "full");
  assert.match(rows[0].effectiveManualSha256, /^[0-9a-f]{64}$/);
  assert.equal(rows[1].event, "host_apply");
  assert.equal(rows[1].id, flowId);
  assert.equal(rows[1].readmeReceipt, "current");
  assert.equal(rows[1].effectiveManualSha256, rows[0].effectiveManualSha256);
  assert.equal(rows[1].receiptManualSha256, rows[0].effectiveManualSha256);
});

test("host_apply telemetry distinguishes missing and stale README receipts", async () => {
  const missing = await handleHostApplyTool({ edit: "return host.id;" });
  const missingId = JSON.parse(missing.content[0].text).id;
  resolveReadmeFirst({ id: "hstale01", manualText: "# old\n\n## Pinned invariants\n\n- old\n" });
  await handleHostApplyTool({ id: "hstale01", edit: "return host.id;" });
  await flushHostApplyLog();
  const rows = readJsonl(logFile);
  const missingRow = rows.find((row) => row.id === missingId);
  const staleRow = rows.find((row) => row.id === "hstale01");
  assert.equal(missingRow.readmeReceipt, "missing");
  assert.equal(staleRow.readmeReceipt, "stale");
  assert.notEqual(staleRow.receiptManualSha256, staleRow.effectiveManualSha256);
});

test("logHostApply appends success and error lines to a temp JSONL file", async () => {
  await logHostApply({
    source: "return 1;",
    idAllocated: true,
    ms: 3,
    result: { id: "h1", value: 1 },
  });
  await logHostApply({
    source: "throw new Error('nope');",
    idAllocated: false,
    ms: 4,
    error: Object.assign(new Error("nope"), { sessionId: "h1" }),
  });
  const rows = readJsonl(logFile);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].value.text, "1");
  assert.equal(rows[1].ok, false);
  assert.equal(rows[1].error, "nope");
});

test("HOST_APPLY_LOG_ENABLED=false does not write", async () => {
  process.env.HOST_APPLY_LOG_ENABLED = "false";
  await logHostApply({ source: "return 1;", result: { id: "h1", value: 1 } });
  assert.equal(fs.existsSync(logFile), false);
});

test("handleHostApplyTool records a successful apply; runHostEdit does not", async () => {
  const mcp = await handleHostApplyTool({ edit: "console.log('hi'); return { ping: true };" });
  await flushHostApplyLog();
  const payload = JSON.parse(mcp.content[0].text);
  assert.equal(payload.value.ping, true);
  const rows = readJsonl(logFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].idAllocated, true);
  assert.equal(rows[0].id, payload.id);
  assert.equal(rows[0].source, "console.log('hi'); return { ping: true };");
  assert.match(rows[0].logs.text, /hi/);
  assert.deepEqual(rows[0].apis, []);

  await runHostEdit("return { skipped: true };");
  await flushHostApplyLog();
  assert.equal(readJsonl(logFile).length, 1);
});

test("handleHostApplyTool logs the original bang source and its API category", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("windows environment profile is unavailable");
    return;
  }
  const source = "! windows-bash run shot\nprintf '%s\\n' '${literal}' `printf raw`\n! <EOF>\nreturn shot.status;";
  const mcp = await handleHostApplyTool({ edit: source });
  assert.equal(mcp.isError, undefined);
  await flushHostApplyLog();
  const rows = readJsonl(logFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, source);
  assert.equal(rows[0].sourceSha256, sourceSha256(source));
  assert.deepEqual(rows[0].apis, ["run"]);
});

test("handleHostApplyTool records errors and observe stubs without image bytes", async () => {
  const failed = await handleHostApplyTool({ edit: "throw new Error('boom');" });
  assert.equal(failed.isError, true);
  const png = await handleHostApplyTool({
    edit: `return await host.observe.image(Uint8Array.from(${JSON.stringify([...PNG_1X1])}));`,
  });
  await flushHostApplyLog();
  const pictured = JSON.parse(png.content[0].text);
  assert.equal(pictured.value.observe, "image");
  const rows = readJsonl(logFile);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ok, false);
  assert.match(rows[0].error, /boom/);
  assert.match(rows[0].traceback, /host_apply -> ERROR Error: boom/);
  assert.equal(rows[1].ok, true);
  assert.deepEqual(rows[1].observe, [{ mimeType: "image/png", bytes: PNG_1X1.length }]);
  assert.equal(JSON.stringify(rows[1]).includes(PNG_1X1.toString("base64")), false);
  assert.ok(rows[1].apis.includes("observe"));
});

test("handleHostApplyTool returns and logs a queued peer message even when the target apply fails", async () => {
  const targetResult = await handleHostApplyTool({ edit: "return host.id;" });
  const target = JSON.parse(targetResult.content[0].text);
  const senderResult = await handleHostApplyTool({
    edit: `return host.message(${JSON.stringify(target.id)}, "correction delivered with error");`,
  });
  assert.equal(senderResult.isError, undefined);

  const failed = await handleHostApplyTool({ id: target.id, edit: "throw new Error('target boom');" });
  assert.equal(failed.isError, true);
  const payload = JSON.parse(failed.content[0].text);
  assert.equal(payload.id, target.id);
  assert.match(payload.error, /target boom/);
  assert.deepEqual(payload.mail, [{ from: senderResult && JSON.parse(senderResult.content[0].text).id, text: "correction delivered with error" }]);

  await flushHostApplyLog();
  const rows = readJsonl(logFile);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].ok, false);
  assert.equal(rows[2].mail[0].text.text, "correction delivered with error");
  assert.equal(rows[2].mail[0].from, payload.mail[0].from);
});

test("handleHostApplyTool still reports an invalid caller id instead of failing while checking messages", async () => {
  const failed = await handleHostApplyTool({ id: "../nope", edit: "return true;" });
  assert.equal(failed.isError, true);
  const payload = JSON.parse(failed.content[0].text);
  assert.equal(payload.id, null);
  assert.match(payload.error, /host id must be/);
});

test("the live log rotates into archives and last-apply lookup still finds idle flows", async () => {
  const previous = process.env.HOST_APPLY_LOG_MAX_BYTES;
  process.env.HOST_APPLY_LOG_MAX_BYTES = "700";
  try {
    await logHostApply({ source: "return 1", result: { id: "flow-idle", value: 1 } });
    for (let i = 0; i < 6; i += 1) {
      await logHostApply({ source: "x".repeat(200), result: { id: "flow-busy", value: i } });
    }
    await flushHostApplyLog();
    const archives = await listHostApplyLogArchives(logFile);
    assert.ok(archives.length >= 1, "expected at least one archive");
    assert.ok(fs.statSync(logFile).size <= 700);
    const rows = [...archives, logFile].flatMap(readJsonl);
    assert.equal(rows.filter((row) => row.id === "flow-busy").length, 6, "rotation must not lose rows");
    const lastBusy = rows.filter((row) => row.id === "flow-busy").at(-1);
    assert.equal(await readLastHostApplyAt("flow-busy"), Date.parse(lastBusy.at));
    const idleRow = rows.find((row) => row.id === "flow-idle");
    const idleInNewestArchive = readJsonl(archives.at(-1)).some((row) => row.id === "flow-idle");
    assert.equal(await readLastHostApplyAt("flow-idle"), idleInNewestArchive ? Date.parse(idleRow.at) : 0);
    assert.equal(await readLastHostApplyAt("flow-missing"), 0);
  } finally {
    if (previous === undefined) delete process.env.HOST_APPLY_LOG_MAX_BYTES;
    else process.env.HOST_APPLY_LOG_MAX_BYTES = previous;
  }
});

test("MCP links receipt to exactly one terminal history row and delivers the result once requested", async () => {
  const decode = reply => JSON.parse(reply.content[0].text);
  const initial = decode(await handleHostApplyTool({
    edit: "await new Promise(r => setTimeout(r, 70)); host.ns.n = (host.ns.n ?? 0) + 1; return host.ns.n;",
    timeout: 5,
  }));
  const id = initial.id;
  const target = initial.execution.id;
  assert.ok(initial.background.includes(target));
  const error = await handleHostApplyTool({ id, edit: "throw new Error('unrelated')" });
  assert.equal(error.isError, true);
  assert.ok(decode(error).background.includes(target));
  const received = decode(await handleHostApplyTool({ id, edit: 'return await host.execution.wait("' + target + '", {ms:2000})' }));
  assert.equal(received.value.value, 1);
  assert.equal(received.background, undefined);
  await flushHostApplyLog();
  const rows = readJsonl(logFile).filter(row => row.execution?.id === target);
  assert.deepEqual(rows.map(row => row.event), ["host_apply_yield", "host_apply"]);
  assert.equal(rows[1].execution.state, "succeeded");
  assert.equal(rows[1].id, id);
  assert.equal(rows[0].source, undefined);
});

const payloadOf = reply => JSON.parse(reply.content[0].text);

test("only a successful edit has a value, including null and falsy returns", async () => {
  for (const value of [undefined, null, false, 0, "", [], {}, { error: "data" }]) {
    const reply = await handleHostApplyTool({ edit: "return " + JSON.stringify(value) });
    assert.equal(reply.isError, undefined);
    const payload = payloadOf(reply);
    assert.equal(payload.execution.state, "succeeded");
    assert.deepEqual(payload.value, value ?? null);
  }
});

test("a concurrent cancel and its waiting target both return normally", async () => {
  const id = "test-cancel";
  const waiting = handleHostApplyTool({ id, edit: 'console.log("partial"); await new Promise(r => setTimeout(r, 5000))' });
  const stop = await handleHostApplyTool({ id, edit: "return host.execution.cancel(host.execution.last().id)" });
  assert.equal(stop.isError, undefined);
  assert.equal(payloadOf(stop).value.state, "cancelling");
  const done = await waiting;
  assert.equal(done.isError, undefined);
  const target = payloadOf(done);
  assert.deepEqual(Object.keys(target).sort(), ["execution", "id"]);
  assert.equal(target.execution.id, payloadOf(stop).value.id);
  assert.equal(target.execution.state, "cancelled");
  const unknown = await handleHostApplyTool({ id, edit: 'host.execution.cancel("unknown")' });
  assert.equal(unknown.isError, true);
  assert.equal(payloadOf(unknown).code, "HOST_EXECUTION_UNKNOWN");
});

test("a failed background result remains data until the collecting script throws", async () => {
  const edit = 'console.log("started"); await new Promise(r => setTimeout(r, 60)); throw new Error("late failure")';
  const receipt = payloadOf(await handleHostApplyTool({ edit, timeout: 5 }));
  const { id, execution } = receipt;
  assert.deepEqual(Object.keys(receipt).sort(), ["background", "execution", "id"]);
  const read = `await host.execution.wait("${execution.id}", {ms:2000})`;
  const raised = await handleHostApplyTool({ id, edit: `const target = ${read}; throw new Error(target.error)` });
  assert.equal(raised.isError, true);
  assert.equal(payloadOf(raised).execution.state, "failed");
  assert.match(payloadOf(raised).background, /failed .* unclaimed/);
  const unrelated = await handleHostApplyTool({ id, edit: "return 0" });
  assert.equal(unrelated.isError, undefined);
  assert.match(payloadOf(unrelated).background, /failed .* unclaimed/);
  const other = await handleHostApplyTool({ edit: "return 0" });
  assert.equal(payloadOf(other).background, undefined);
  await handleHostApplyTool({ edit: `host.message("${id}", "hello")` });
  const rejected = await handleHostApplyTool({ id, edit: " " });
  assert.equal(rejected.isError, true);
  assert.match(payloadOf(rejected).background, /failed .* unclaimed/);
  assert.equal(payloadOf(rejected).mail, undefined);
  assert.equal(payloadOf(rejected).execution, undefined);
  for (const first of [true, false]) {
    const reply = await handleHostApplyTool({ id, edit: "return " + read });
    assert.equal(reply.isError, undefined);
    const payload = payloadOf(reply);
    assert.equal(payload.execution.state, "succeeded");
    assert.equal(payload.background, undefined);
    assert.equal(payload.mail?.[0].text, first ? "hello" : undefined);
    assert.equal(payload.value.id, execution.id);
    assert.equal(payload.value.state, "failed");
    assert.match(payload.value.error, /late failure/);
    assert.deepEqual(payload.value.logs, ["started"]);
    assert.equal(payload.value.mail, undefined);
  }
});

test("immediate failure and replay preserve diagnostics without inline media", async () => {
  const edit = `await host.observe.image(Uint8Array.from(${JSON.stringify([...PNG_1X1])}));
    console.log("before"); /* host.write( */ throw new SyntaxError("Unexpected token")`;
  const reply = await handleHostApplyTool({ edit });
  assert.equal(reply.isError, true);
  assert.equal(reply.content.length, 1);
  const { id, execution, ...failure } = payloadOf(reply);
  assert.deepEqual(failure.logs, ["before"]);
  assert.match(failure.hint, /bang write/);
  assert.equal(failure.observe, undefined);
  assert.equal(failure.value, undefined);
  const replay = await handleHostApplyTool({ id, edit: `return host.execution.result("${execution.id}")` });
  assert.equal(replay.content.length, 1);
  assert.deepEqual(payloadOf(replay).value, { ...execution, ...failure });
});

test("inbox hook errors accompany only the next admitted reply", async () => {
  const { id } = payloadOf(await handleHostApplyTool({
    edit: 'host.inbox.onMailAfterApply(() => { throw new Error("hook failed") })',
  }));
  await handleHostApplyTool({ edit: `host.message("${id}", "hello")` });
  const first = await handleHostApplyTool({ id, edit: "return true" });
  assert.equal(first.isError, undefined);
  const payload = payloadOf(first);
  assert.match(payload.inboxError, /hook failed/);
  assert.equal(payload.logs, undefined);
  const next = payloadOf(await handleHostApplyTool({ id, edit: `return host.execution.result("${payload.execution.id}")` }));
  assert.equal(next.inboxError, undefined);
  assert.equal(next.value.inboxError, undefined);
  assert.equal(next.value.mail, undefined);
});
