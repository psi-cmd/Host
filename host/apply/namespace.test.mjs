import assert from "node:assert/strict";
import test from "node:test";
import { applyDeadlineGate } from "./gate.mjs";
import { occupiedKeys, releaseNamespace, wrapNamespace } from "./namespace.mjs";

function execution(t, id, flowId = "F") {
  const controller = new AbortController();
  const owner = { id, flowId, signal: controller.signal };
  const gate = { active: true, execution: owner };
  const release = () => { gate.active = false; releaseNamespace(owner); };
  t.after(release);
  return {
    run: (fn) => applyDeadlineGate.run({ flowId, applyGate: gate }, fn),
    keys: () => occupiedKeys(owner),
    cancel: () => controller.abort(Object.assign(new Error("cancelled"), { code: "HOST_EXECUTION_CANCELLED" })),
    release,
  };
}

test("shared primitive and absent reads require a sole reader before upgrade", async (t) => {
  const a = execution(t, "A");
  const b = execution(t, "B");
  const ns = wrapNamespace({ count: 1 }, "F");
  await a.run(async () => {
    assert.equal(ns.count, 1);
    await assert.rejects(async () => {
      ns.mail ??= await b.run(async () => {
        assert.equal(ns.count, 1);
        assert.ok(!("mail" in ns));
        return {};
      });
    }, { code: "HOST_NS_BUSY", details: { key: "mail", blockers: ["B"] } });
    assert.throws(() => ns.count++, { code: "HOST_NS_BUSY" });
    b.release();
    ns.count++;
    ns.mail = {};
    assert.equal(ns.count, 2);
  });
  assert.deepEqual(a.keys(), ["count", "mail"]);
  a.release();
  assert.deepEqual(a.keys(), []);
  assert.equal(ns.count, 2);
});

test("retained proxies respect current owners, direct aliases and descriptor access", (t) => {
  const a = execution(t, "A");
  const b = execution(t, "B");
  const value = {};
  const fn = () => {};
  const bag = { value, alias: value, fn, fnAlias: fn };
  const ns = wrapNamespace(bag, "F");
  const other = wrapNamespace(bag, "F");
  a.run(() => {
    assert.equal(ns.value, value);
    assert.equal(ns.fn, fn);
  });
  b.run(() => {
    assert.deepEqual(Reflect.ownKeys(ns), ["value", "alias", "fn", "fnAlias"]);
    for (const act of [
      () => ns.value, () => other.alias, () => ns.fnAlias,
      () => Object.getOwnPropertyDescriptor(ns, "alias"),
      () => Object.defineProperty(ns, "value", { value: 1 }),
      () => delete ns.value, () => { other.value = 1; }, () => { ns.third = value; },
    ]) assert.throws(act, { code: "HOST_NS_BUSY" });
    assert.deepEqual(b.keys(), []);
    ns.unrelated = 2;
    assert.equal(ns.unrelated, 2);
    a.release();
    assert.equal(ns.alias, value);
  });
});

test("reserved keys and flow-local claims remain independent, cancellation holds claims until settlement", (t) => {
  const a = execution(t, "A");
  const b = execution(t, "B");
  const c = execution(t, "C", "G");
  const shared = {};
  const ns = wrapNamespace({ shared, console: {}, workspace: {}, mcp: {} }, "F");
  const other = wrapNamespace({ shared }, "G");
  a.run(() => {
    assert.ok(ns.console && ns.workspace && ns.mcp);
    assert.equal(ns.shared, shared);
  });
  assert.deepEqual(a.keys(), ["shared"]);
  c.run(() => {
    assert.equal(other.shared, shared);
    assert.throws(() => ns.shared, { code: "HOST_APPLY_INACTIVE" });
  });
  a.cancel();
  a.run(() => assert.throws(() => { ns.shared = 0; }, { code: "HOST_EXECUTION_CANCELLED" }));
  b.run(() => assert.throws(() => ns.shared, { code: "HOST_NS_BUSY" }));
  a.release();
  b.run(() => assert.equal(ns.shared, shared));
  b.release();
  b.run(() => assert.throws(() => ns.shared, { code: "HOST_APPLY_INACTIVE" }));
});
