import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { applyContext } from "./gate.mjs";
import { bangTraceArgs, bangTraceLabel, createApplyTrace, createTracedHostApi, formatTrace, summarizeTraceValue } from "./trace.mjs";

test("compact trace separates parallel operations and keeps progress on one line", () => {
  assert.equal(formatTrace([
    { line: 2, column: 31, operation: "host.inbox.wait", status: "started", elapsedMs: 2418 },
    { line: 4, operation: "mail.archive", status: "started", elapsedMs: 37000,
      progress: { phase: "archive", done: 1280, total: 4500, op: "op-1" } },
    { operation: "child", status: "error", elapsedMs: 12 },
    { line: 7, column: 1, operation: "bang[2]@L7 run", status: "ok", elapsedMs: 4 },
  ]), "L2:31 host.inbox.wait running 2.4s\nL4 mail.archive running 37s 1280/4500 op-1\nchild error 12ms\nL7:1 bang[2] run ok 4ms");
  assert.equal(formatTrace([]), "");
});

test("trace value summary omits long strings but keeps ordinary call structure", () => {
  assert.equal(summarizeTraceValue("short"), '"short"');
  assert.equal(summarizeTraceValue("x".repeat(300)), "<string 300 chars>");
  assert.equal(
    summarizeTraceValue({ on: "windows-bash", nested: { body: "x".repeat(300) } }),
    '{"on":"windows-bash", "nested":{"body":<string 300 chars>}}',
  );
});

test("apply trace also omits oversized error messages", () => {
  const trace = createApplyTrace({ stringLimit: 32 });
  assert.match(trace.renderFailure(new Error("e".repeat(200))), /Error: <string 200 chars>/);
  assert.doesNotMatch(trace.renderFailure(new Error("e".repeat(200))), /eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/);
});

test("apply trace reports completed, failed, and in-flight operations without replaying long payloads", async () => {
  let tick = 100;
  const trace = createApplyTrace({ now: () => tick, stringLimit: 16 });
  const ok = trace.call("host.write", ["a.txt", "x".repeat(80)], () => {
    tick += 4;
    return { bytes: 80 };
  });
  assert.deepEqual(ok, { bytes: 80 });
  const pending = trace.call("host.run", [{ on: "windows-bash" }, "sleep forever"], () => new Promise(() => {}));
  void pending;
  tick += 21;
  const text = trace.renderFailure(new Error("provider deadline exceeded after 25ms"));
  assert.match(text, /op\[1\] host\.write\("a\.txt", <string 80 chars>\) -> ok \[4ms\]/);
  assert.match(text, /op\[2\] host\.run\(/);
  assert.match(text, /-> in_flight \[21ms\]/);
  assert.doesNotMatch(text, /xxxxxxxxxxxxxxxxxxxx/);
});

test("traced host api records actual function calls", async () => {
  const trace = createApplyTrace();
  const host = createTracedHostApi(
    {
      async write(path, body) { return { path, bytes: body.length }; },
      workspace: { set(input) { return input.cwd; } },
      ns: { untouched() { return 1; } },
    },
    trace,
  );
  await host.write("a.txt", "body");
  host.workspace.set({ on: "windows-bash", cwd: "C:/work" });
  const text = trace.renderFailure(new Error("later failure"));
  assert.match(text, /host\.write/);
  assert.match(text, /host\.workspace\.set/);
});

test("bang trace labels use stable bang ordinals and source lines", () => {
  const cell = { bangIndex: 2, headerLine: 14, operation: "write", profile: "windows-bash", path: "a.txt", payload: "body" };
  assert.equal(bangTraceLabel(cell), "bang[2]@L14 write windows-bash");
  assert.deepEqual(bangTraceArgs(cell), ["a.txt", "body"]);
});

test("trace cursors capture late completions, coalesce progress and preserve live branches on overflow", async () => {
  const trace = createApplyTrace({ maxEvents: 2 });
  const deferred = Promise.withResolvers();
  const slow = trace.call("slow", ["secret"], async () => {
    const report = trace.captureProgress();
    report({ done: 1 });
    await Promise.resolve();
    report({ done: 2, total: 5, body: "secret" });
    return deferred.promise;
  });
  await Promise.resolve();
  const start = trace.snapshot();
  assert.equal(start.events.length, 1);
  assert.deepEqual(start.events[0].progress, { done: 2, total: 5 });
  assert.doesNotMatch(JSON.stringify(start), /secret/);
  for (let i = 0; i < 3; i++) trace.call("fast", [], () => i);
  const next = trace.snapshot({ after: start.cursor, limit: 1 });
  assert.equal(next.gap, true);
  assert.equal(next.more, true);
  assert.equal(trace.active()[0].id, start.events[0].id);
  const last = trace.snapshot({ after: next.cursor });
  deferred.resolve(1);
  await slow;
  const complete = trace.snapshot({ after: last.cursor });
  assert.deepEqual(complete.events.map(e => [e.id, e.status]), [[1, "ok"]]);
  assert.equal(complete.more, false);
  assert.deepEqual(trace.active(), []);
});

test("retained frozen capability methods trace into the caller with original source locations", async () => {
  const first = createApplyTrace();
  const api = Object.freeze({
    count: 41,
    read() { assert.equal(this, api); return this.count + 1; },
  });
  const host = createTracedHostApi({ elevated: { async load() { return api; } } }, first);
  const retained = await host.elevated.load("mail");
  assert.equal(retained, await host.elevated.load("mail"));
  assert.equal(retained.read, retained.read);
  assert.ok(Object.isFrozen(retained));
  first.close();
  const trace = createApplyTrace();
  const applyGate = { trace };
  const result = applyContext.run({ applyGate }, () =>
    vm.runInNewContext("(function(){\n\nreturn retained.read();\n})()", { retained }, { filename: "host-apply.js" }));
  assert.equal(result, 42);
  const event = trace.snapshot().events[0];
  assert.equal(event.operation, "mail.read");
  assert.equal(event.line, 2);
  assert.ok(event.column > 0);
  assert.equal(first.snapshot().events.length, 2);
  assert.equal(trace.inspectionOnly(), false);
});

test("cancellation blocks new calls while drain waits for prior operations and close drops arguments", async () => {
  const trace = createApplyTrace();
  const controller = new AbortController();
  const applyGate = { trace, execution: controller };
  const host = createTracedHostApi({ execution: { list() { return []; } } }, trace);
  host.execution.list();
  assert.equal(trace.inspectionOnly(), true);
  const deferred = Promise.withResolvers();
  const pending = trace.call("outside", ["secret"], () => deferred.promise);
  controller.abort();
  assert.throws(() => applyContext.run({ applyGate }, () => host.execution.list()), /abort/i);
  let ended = false;
  const drain = trace.drain().then(() => { ended = true; });
  await Promise.resolve();
  assert.equal(ended, false);
  deferred.reject(new Error("private"));
  await assert.rejects(pending, /private/);
  await drain;
  assert.equal(ended, true);
  trace.close();
  assert.doesNotMatch(JSON.stringify(trace.events), /secret|private/);
});

test("nested spans preserve parent IDs and bang source lines", async () => {
  const trace = createApplyTrace();
  await trace.call("bang[1]@L13 run", [], async () => {
    await Promise.resolve();
    trace.call("child", [], () => 42);
  });
  const [outer, inner] = trace.events;
  assert.equal(outer.line, 13);
  assert.equal(inner.parentId, outer.id);
});

test("progress follows the captured call across parallel spans and expires on settlement", async () => {
  const trace = createApplyTrace();
  const gate = Promise.withResolvers();
  let report;
  const first = trace.call("first", [], () => {
    report = trace.captureProgress();
    report({ done: 4, total: 12, unit: "items", phase: "copy", op: "op-1" });
    return gate.promise;
  });
  const before = trace.snapshot();
  trace.call("second", [], () => {
    const other = trace.captureProgress();
    other.update(3);
    report.update();
    report.update(2);
    report.update(NaN);
  });
  assert.equal(before.events[0].progress.done, 4);
  const next = trace.snapshot({ after: before.cursor });
  assert.equal(next.events.length, 2);
  assert.equal(next.events.find(e => e.operation === "second").progress.done, 3);
  assert.match(formatTrace(trace.active()), /first running .* copy 7\/12 items op-1/);
  report({ done: 2, unit: "bytes" });
  assert.match(formatTrace(trace.active()), / 2 bytes$/);
  gate.resolve();
  await first;
  const settled = trace.snapshot();
  report.update();
  report({ phase: "late" });
  assert.deepEqual(trace.snapshot(), settled);
  assert.equal(trace.captureProgress(), undefined);
});

test("free text overrides the display without losing the counter or advancing duplicate cursors", () => {
  const trace = createApplyTrace({ now: () => 0 });
  let progress;
  trace.call("mail.archive", [], () => {
    progress = trace.captureProgress();
    progress({ done: 7, total: 10, unit: "messages", op: "op-1" });
    progress.update("  7/10 messages,\r\n1 failed\t\u2028retrying  ");
    assert.equal(formatTrace(trace.active()), "mail.archive running 0ms 7/10 messages, 1 failed retrying");
    const snapshot = trace.snapshot();
    progress.update("7/10 messages, 1 failed retrying");
    assert.equal(trace.snapshot().cursor, snapshot.cursor);
    progress.update(2);
    assert.equal(formatTrace(trace.active()), "mail.archive running 0ms 9/10 messages op-1");
    assert.equal(snapshot.events[0].progress.text, "7/10 messages, 1 failed retrying");
    progress.update("x".repeat(159) + "\u{1f3a7}".repeat(20));
    const text = trace.active()[0].progress.text;
    assert.ok(text.length <= 160 && text.isWellFormed());
    progress.update("");
    assert.equal(trace.active()[0].progress.text, undefined);
    progress("finalizing");
    progress({ phase: "saved" });
    assert.equal(formatTrace(trace.active()), "mail.archive running 0ms saved");
  });
  const end = trace.snapshot();
  progress.update("late");
  assert.deepEqual(trace.snapshot(), end);
});
