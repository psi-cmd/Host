import test from "node:test";
import assert from "node:assert/strict";
import { closeAllHostSessions, createHostApi, hostEditToMcpResult, runHostEdit } from "../runtime.mjs";
import { backgroundStatus, beginExecution, executionApi, supervise } from "./execution.mjs";

test.afterEach(() => closeAllHostSessions("execution test"));
const call = (id, edit, timeoutMs) => runHostEdit(edit, { id, timeoutMs });
const collect = (id, target) => call(id, 'return await host.execution.wait("' + target + '", {ms:2000})');

test("yield keeps VM state, key claims, timers and result until successful collection", async () => {
  const id = "exec-claims";
  const latch = Promise.withResolvers();
  const host = createHostApi(id);
  host.ns.gate = latch.promise;
  host.ns.box = { count: 0 };
  const receipt = await call(id, [
    "const box = host.ns.box;",
    "await host.ns.gate;",
    "await new Promise(resolve => setTimeout(resolve, 5));",
    "console.log('finished'); return ++box.count;",
  ].join("\n"), 12);
  const target = receipt.execution.id;
  assert.equal(receipt.execution.state, "running");
  assert.ok(receipt.background.includes(target));
  assert.equal(receipt.execution.trace, undefined);
  assert.deepEqual(receipt.execution.occupied, ["box", "gate"]);
  assert.equal((await call(id, "return host.execution.last()")).value.id, target);
  await assert.rejects(call(id, "host.ns.box = {}"), e => e.code === "HOST_NS_BUSY" && e.background.includes(target));
  await assert.rejects(call(id, "await host.close()"), { code: "HOST_FLOW_BUSY" });
  await assert.rejects(call("other", 'host.execution.get("' + target + '")'), { code: "HOST_EXECUTION_UNKNOWN" });
  assert.equal((await call(id, "return host.ns.free = 1")).value, 1);
  latch.resolve();
  await assert.rejects(call(id, 'await host.execution.wait("' + target + '"); throw new Error("lost")'), /lost/);
  const check = await call(id, 'return host.execution.get("' + target + '")');
  assert.match(check.background, /succeeded .* unclaimed/);
  const result = await collect(id, target);
  assert.equal(result.background, undefined);
  assert.deepEqual(result.value.logs, ["finished"]);
  assert.equal(result.value.value, 1);
  assert.deepEqual((await collect(id, target)).value, result.value);
  assert.equal((await call(id, "return host.ns.box.count")).value, 1);
});

test("disconnect abandons only the waiter and late errors keep trace and history", async () => {
  const id = "exec-disconnect";
  const events = [];
  const waiter = new AbortController();
  const pending = runHostEdit('host.list();\nawait host.inbox.wait({timeoutMs:5000});\nthrow new Error("late failure")',
    { id, signal: waiter.signal, onEvent: e => events.push(e) });
  waiter.abort();
  const receipt = await pending;
  const target = receipt.execution.id;
  assert.match(receipt.execution.trace, /^L2:\d+ host\.inbox\.wait running \d+ms$/);
  assert.equal(receipt.execution.active, undefined);
  assert.equal(events[0].execution.active[0].operation, "host.inbox.wait");
  const first = await call(id, 'return host.execution.trace("' + target + '",{limit:1})');
  assert.match(first.value.trace, /^L1:\d+ host\.list ok /);
  assert.equal(first.value.more, true);
  assert.equal(first.value.events, undefined);
  const peek = await call(id, 'return await host.execution.wait("' + target + '",{ms:1})');
  assert.equal(peek.value.state, "running");
  await call("peer", 'host.message("' + id + '","wake")');
  const collected = await collect(id, target);
  assert.equal(collected.value.state, "failed");
  assert.match(collected.value.error, /late failure/);
  assert.equal(collected.mail[0].text, "wake");
  assert.equal((await collect(id, target)).mail, undefined);
  assert.deepEqual(events.map(e => e.event), ["host_apply_yield", "host_apply"]);
  const trace = await call(id, 'return host.execution.trace("' + target + '")');
  assert.match(trace.value.trace, /^L1:\d+ host\.list ok .*\nL2:\d+ host\.inbox\.wait ok /);
  assert.equal(events[1].trace.events[1].status, "ok");
  const next = await call(id, 'return host.execution.trace("' + target + '",{after:' + first.value.cursor + '})');
  assert.match(next.value.trace, /^L2:\d+ host\.inbox\.wait ok /);
  assert.equal(next.value.more, false);
  assert.equal(next.value.gap, false);
});

test("cancel wakes timers, drains the execution and waives collection", async () => {
  const id = "exec-cancel";
  const receipt = await call(id, "host.ns.n = 1; await new Promise(r=>setTimeout(r,30000)); host.ns.n = 2;", 10);
  const target = receipt.execution.id;
  const stop = await call(id, 'return host.execution.cancel("' + target + '")');
  assert.equal(stop.value.state, "cancelling");
  const after = await collect(id, target);
  assert.equal(after.value.state, "cancelled");
  assert.equal(after.background, undefined);
  assert.equal((await call(id, "return host.ns.n")).value, 1);
  assert.equal((await call(id, 'return host.execution.cancel("' + target + '")')).value.state, "cancelled");
});

test("background results retain inline media and large data until flow close", async () => {
  const id = "exec-media";
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const receipt = await call(id, 'await new Promise(r=>setTimeout(r,60)); await host.observe.image({data:"' + png + '"}); return "z".repeat(300000);', 10);
  const result = await collect(id, receipt.execution.id);
  assert.equal(result.value.value.length, 300000);
  assert.equal(hostEditToMcpResult(result).content[1].data, png);
  await call(id, "await host.close()");
  await assert.rejects(collect(id, receipt.execution.id), { code: "HOST_EXECUTION_UNKNOWN" });
});

test("bounded bar, paged lookup, late cancellation and wait cycles", async () => {
  const flow = "exec-bar";
  const a = beginExecution(flow, 1000);
  const b = beginExecution(flow, 1000);
  await assert.rejects(executionApi(a).wait(a.id), { code: "HOST_EXECUTION_CYCLE" });
  const waiting = executionApi(a).wait(b.id, { ms: 10 });
  await assert.rejects(executionApi(b).wait(a.id), { code: "HOST_EXECUTION_CYCLE" });
  await waiting;
  const work = Array.from({length: 18}, () => beginExecution(flow, 0));
  const release = Promise.withResolvers();
  await Promise.all(work.map(r => supervise(r, async () => {
    await release.promise;
    return { id: flow, value: 42 };
  })));
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const bar = backgroundStatus(flow);
  assert.match(bar, /\+\d+ more/);
  assert.ok(bar.length < 260);
  const api = executionApi(a);
  assert.equal(api.list({after: b.id, limit: 1})[0].id, work[0].id);
  assert.equal(api.cancel(work[0].id).state, "succeeded");
  assert.ok(api.get(work[0].id).unclaimed);
});

test("unavailable storage preserves terminal state and the unclaimed reminder", async () => {
  const flow = "exec-unavailable";
  const target = beginExecution(flow, 0);
  const latch = Promise.withResolvers();
  await supervise(target, () => latch.promise);
  latch.resolve({ id: flow, value: () => {} }); // Cannot be serialized by V8.
  const reader = beginExecution(flow, 2000);
  const api = executionApi(reader);
  const reply = await supervise(reader, async () => ({ id: flow, value: await api.wait(target.id) }));
  assert.equal(reply.value.state, "succeeded");
  assert.equal(reply.value.code, "HOST_RESULT_UNAVAILABLE");
  assert.equal(reply.value.resultUnavailable, true);
  assert.equal(reply.value.unclaimed, true);
  assert.match(backgroundStatus(flow), /succeeded .* unclaimed/);
});

test("the status bar uses the same subsecond precision and rounding as active calls", async () => {
  const flow = "exec-rounding";
  const target = beginExecution(flow, 0);
  const release = Promise.withResolvers();
  await supervise(target, () => release.promise);
  release.resolve({ id: flow, value: 1 });
  await new Promise(resolve => setImmediate(resolve));
  for (const [ms, expected] of [[42, "42ms"], [2418, "2.4s"], [24998, "25s"]]) {
    target.start = 0;
    target.end = ms;
    assert.equal(backgroundStatus(flow), target.id + " succeeded " + expected + " unclaimed");
  }
});
