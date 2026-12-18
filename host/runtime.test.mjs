import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { listHostEnvironments, wslEnvironmentOn } from "./environments.mjs";

// The built-in shell profile of the machine running the tests.
const LOCAL_ON = process.platform === "win32" ? "windows-bash" : wslEnvironmentOn(process.env.WSL_DISTRO_NAME || "WSL");
import { setHostFridaForTest } from "./frida.mjs";
import {
  attachConnectedProfile,
  closeAllHostSessions,
  detachConnectedProfile,
  HostEditError,
  hostEditToMcpResult,
  normalizeSpawnProfile,
  readHostFlowApplyActivity,
  runHostEdit,
} from "./runtime.mjs";
import { missingRequirement } from "./testing/requirements.mjs";

let mailStoreTestDir = "";
let previousMailStoreFile;
let previousApplyLogFile;
let previousTaskStoreFile;

test.beforeEach(() => {
  previousMailStoreFile = process.env.HOST_MAIL_STORE_FILE;
  previousApplyLogFile = process.env.HOST_APPLY_LOG_FILE;
  previousTaskStoreFile = process.env.HOST_TASK_STORE_FILE;
  mailStoreTestDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-runtime-mail-"));
  process.env.HOST_MAIL_STORE_FILE = path.join(mailStoreTestDir, "mail.jsonl");
  process.env.HOST_APPLY_LOG_FILE = path.join(mailStoreTestDir, "apply.jsonl");
  process.env.HOST_TASK_STORE_FILE = path.join(mailStoreTestDir, "tasks.jsonl");
});

test.afterEach(() => {
  if (mailStoreTestDir) fs.rmSync(mailStoreTestDir, { recursive: true, force: true });
  mailStoreTestDir = "";
  if (previousMailStoreFile === undefined) delete process.env.HOST_MAIL_STORE_FILE;
  else process.env.HOST_MAIL_STORE_FILE = previousMailStoreFile;
  if (previousApplyLogFile === undefined) delete process.env.HOST_APPLY_LOG_FILE;
  else process.env.HOST_APPLY_LOG_FILE = previousApplyLogFile;
  if (previousTaskStoreFile === undefined) delete process.env.HOST_TASK_STORE_FILE;
  else process.env.HOST_TASK_STORE_FILE = previousTaskStoreFile;
});

function firstWslOn() {
  return listHostEnvironments().find((item) => item.via === "wsl")?.on || "";
}

function runtimeTempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `host-runtime-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pwdLine() {
  return "(Get-Location).Path";
}

function runtimeFridaFake() {
  class Signal {
    constructor() {
      this.handlers = new Set();
    }
    connect(handler) {
      this.handlers.add(handler);
    }
    disconnect(handler) {
      this.handlers.delete(handler);
    }
    emit(...args) {
      for (const handler of this.handlers) handler(...args);
    }
  }
  const attached = [];
  return {
    attached,
    runtime: {
      async getLocalDevice() {
        return {
          async enumerateProcesses() {
            return [{ pid: 4242, name: "target.exe" }];
          },
          async attach(pid) {
            const session = {
              pid,
              detached: new Signal(),
              isDetached: false,
              async createScript(source) {
                const script = {
                  source,
                  message: new Signal(),
                  destroyed: new Signal(),
                  isDestroyed: false,
                  exports: {},
                  async load() {
                    const token = /__hostFridaEval:\s*"([^"]+)"/.exec(source)?.[1];
                    if (token) {
                      queueMicrotask(() =>
                        script.message.emit({
                          type: "send",
                          payload: { __hostFridaEval: token, ok: true, value: { pid } },
                        }),
                      );
                    }
                  },
                  async unload() {
                    script.isDestroyed = true;
                    script.destroyed.emit();
                  },
                  post() {},
                };
                return script;
              },
              async detach() {
                session.isDetached = true;
                session.detached.emit("application-requested");
              },
            };
            attached.push(session);
            return session;
          },
        };
      },
    },
  };
}

test("runHostEdit allocates a flow id and wraps the return value", async () => {
  try {
    const result = await runHostEdit("return { ok: true, flow: host.id, legacy: ['profile', 'distro', 'user'].filter((key) => key in host) };");
    assert.match(result.id, /^h[0-9a-f]{8}$/);
    assert.equal(result.value.ok, true);
    assert.deepEqual(result.value.legacy, []);
    assert.equal(result.value.flow, result.id);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.id is a stable read-only flow identity", async () => {
  try {
    const result = await runHostEdit(`
const before = host.id;
try { host.id = "h-overwrite"; } catch {}
try { delete host.id; } catch {}
return { before, after: host.id, enumerable: Object.keys(host).includes("id") };
`);
    assert.equal(result.value.before, result.id);
    assert.equal(result.value.after, result.id);
    assert.equal(result.value.enumerable, true);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host._allocateFlowId reserves an unused child flow until it is consumed or released", async () => {
  try {
    const owner = await runHostEdit(`
const a = host._allocateFlowId();
const b = host._allocateFlowId();
return { a, b };
`);
    assert.match(owner.value.a, /^h[0-9a-f]{8}$/);
    assert.match(owner.value.b, /^h[0-9a-f]{8}$/);
    assert.notEqual(owner.value.a, owner.value.b);

    const child = await runHostEdit("return host.id;", { id: owner.value.a });
    assert.equal(child.id, owner.value.a);
    assert.equal(child.value, owner.value.a);

    const released = await runHostEdit(
      `return host._releaseFlowId(${JSON.stringify(owner.value.b)});`,
      { id: owner.id },
    );
    assert.deepEqual(released.value, { released: true, id: owner.value.b });
    const releasedAgain = await runHostEdit(
      `return host._releaseFlowId(${JSON.stringify(owner.value.b)});`,
      { id: owner.id },
    );
    assert.deepEqual(releasedAgain.value, { released: false, id: owner.value.b });
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.message delivers free-form peer context once on the target flow", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const sender = await runHostEdit(`
return host.message(${JSON.stringify(target.id)}, "I followed your work through the failed lookup hook. Re-check whether the trigger exercises that path.");
`);
    assert.deepEqual(sender.value, { from: sender.id, to: target.id, queued: true });

    const delivered = await runHostEdit("return { resumed: true };", { id: target.id });
    assert.deepEqual(delivered.mail, [{
      from: sender.id,
      text: "I followed your work through the failed lookup hook. Re-check whether the trigger exercises that path.",
    }]);
    assert.equal(delivered.value.resumed, true);
    const mcpPayload = JSON.parse(hostEditToMcpResult(delivered).content[0].text);
    assert.deepEqual(mcpPayload.mail, delivered.mail);

    const consumed = await runHostEdit("return { resumed: true };", { id: target.id });
    assert.equal(consumed.mail, undefined);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.message preserves multiple free-form messages in arrival order", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    await runHostEdit(`
host.message(${JSON.stringify(target.id)}, "first peer note");
host.message(${JSON.stringify(target.id)}, "second peer note");
return true;
`);

    const delivered = await runHostEdit("return true;", { id: target.id });
    assert.deepEqual(delivered.mail, [
      { from: delivered.mail[0].from, text: "first peer note" },
      { from: delivered.mail[0].from, text: "second peer note" },
    ]);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.message can reach an already-running target apply before its result is wrapped", { skip: missingRequirement("pwsh") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows timing fixture uses windows-pwsh");
    return;
  }
  try {
    const target = await runHostEdit("return host.id;");
    const running = runHostEdit(
      `await host.run({ on: "windows-pwsh", timeoutMs: 2000 }, "Start-Sleep -Milliseconds 300"); return "target-done";`,
      { id: target.id },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "mid-flight correction");`);
    const delivered = await running;
    assert.equal(delivered.value, "target-done");
    assert.deepEqual(delivered.mail, [{ from: delivered.mail[0].from, text: "mid-flight correction" }]);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.message can queue to a flow id with no current namespace", async () => {
  try {
    const sent = await runHostEdit(`return host.message("hffffffff", "queued before target resumes");`);
    assert.deepEqual(sent.value, { from: sent.id, to: "hffffffff", queued: true });
    const delivered = await runHostEdit(`return { resumed: true };`, { id: "hffffffff" });
    assert.equal(delivered.value.resumed, true);
    assert.deepEqual(delivered.mail, [{ from: sent.id, text: "queued before target resumes" }]);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.inbox.wait resumes JavaScript on queued mail without consuming the mail", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const sender = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "already queued");`);
    const delivered = await runHostEdit(`
const wake = await host.inbox.wait({ timeoutMs: 200 });
return { wake, continued: true };
`, { id: target.id });
    assert.equal(delivered.value.wake.reason, "message");
    assert.equal(delivered.value.wake.waitedMs, 0);
    assert.equal(delivered.value.continued, true);
    assert.deepEqual(delivered.mail, [{ from: sender.id, text: "already queued" }]);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.inbox.wait pauses the apply execution deadline and resumes at the next JavaScript statement", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const running = runHostEdit(`
const startedAt = Date.now();
await new Promise((resolve) => setTimeout(resolve, 20));
const wake = await host.inbox.wait({ timeoutMs: 500 });
await new Promise((resolve) => setTimeout(resolve, 20));
return { wake, continued: true, elapsedMs: Date.now() - startedAt };
`, { id: target.id, timeoutMs: 70 });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const sender = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "deadline interrupt");`);
    const delivered = await running;
    assert.equal(delivered.value.wake.reason, "message");
    assert.equal(delivered.value.continued, true);
    assert.ok(delivered.value.elapsedMs >= 100);
    assert.deepEqual(delivered.mail, [{ from: sender.id, text: "deadline interrupt" }]);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.inbox.wait does not reuse one pending message for a later wait in the same apply", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const running = runHostEdit(`
const first = await host.inbox.wait({ timeoutMs: 500 });
const second = await host.inbox.wait({ timeoutMs: 60 });
return { first, second };
`, { id: target.id });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const sender = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "one interrupt");`);
    const delivered = await running;
    assert.equal(delivered.value.first.reason, "message");
    assert.equal(delivered.value.second.reason, "timeout");
    assert.ok(delivered.value.second.waitedMs >= 40);
    assert.deepEqual(delivered.mail, [{ from: sender.id, text: "one interrupt" }]);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("an unawaited host.inbox.wait is cancelled cleanly when its apply ends", async () => {
  try {
    const first = await runHostEdit(`
host.inbox.wait({ timeoutMs: 500 });
return "apply-ended";
`);
    assert.equal(first.value, "apply-ended");
    const second = await runHostEdit(`return await host.inbox.wait({ timeoutMs: 30 });`, { id: first.id });
    assert.equal(second.value.reason, "timeout");
    assert.equal(second.mail, undefined);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("runHostEdit records process-global flow apply activity", async () => {
  try {
    const first = await runHostEdit("return host.id;");
    const firstActivity = readHostFlowApplyActivity(first.id);
    assert.equal(firstActivity.active, 0);
    assert.ok(firstActivity.lastApplyAt > 0);
    assert.ok(firstActivity.sequence >= 1);

    await runHostEdit("return true;", { id: first.id });
    const secondActivity = readHostFlowApplyActivity(first.id);
    assert.equal(secondActivity.active, 0);
    assert.ok(secondActivity.lastApplyAt >= firstActivity.lastApplyAt);
    assert.equal(secondActivity.sequence, firstActivity.sequence + 1);
    assert.equal(secondActivity.mailClaimSequence, firstActivity.mailClaimSequence);
    assert.equal(secondActivity.lastMailClaimAt, firstActivity.lastMailClaimAt);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("Host inbox exposes persistent mail plus canonical once naming with the old post-apply alias", async () => {
  const result = await runHostEdit(`return {
    history: typeof host.inbox.history,
    onMail: typeof host.inbox.onMail,
    onMailAfterApplyOnce: typeof host.inbox.onMailAfterApplyOnce,
    onMailAfterApply: typeof host.inbox.onMailAfterApply,
    cancelOnMailAfterApply: typeof host.inbox.cancelOnMailAfterApply,
    afterIdle: typeof host.inbox.afterIdle,
  };`);
  assert.deepEqual(result.value, {
    history: "function",
    onMail: "function",
    onMailAfterApplyOnce: "function",
    onMailAfterApply: "function",
    cancelOnMailAfterApply: "undefined",
    afterIdle: "undefined",
  });
});

test("host.self exposes the current flow and delegates activeReceive only after a provider binds it", async () => {
  try {
    const unbound = await runHostEdit(`
let unavailable;
try { host.self.activeReceive; } catch (error) { unavailable = error.code; }
return { id: host.self.id, provider: host.self.provider, unavailable };
`);
    assert.deepEqual(unbound.value, {
      id: unbound.id,
      provider: null,
      unavailable: "HOST_SELF_ACTIVE_RECEIVE_UNAVAILABLE",
    });

    const bound = await runHostEdit(`
host._bindSelf({ provider: "test" });
let unavailable;
try { host.self.activeReceive; } catch (error) { unavailable = error.code; }
const senders = new Set();
host._bindSelf({ provider: "test", activeReceive: {
  add(id) { senders.add(id); return [...senders]; },
  remove(id) { senders.delete(id); return [...senders]; },
  list() { return [...senders]; },
} });
return { provider: host.self.provider, unavailable, added: host.self.activeReceive.add("h-peer") };
`, { id: unbound.id });
    assert.deepEqual(bound.value, {
      provider: "test",
      unavailable: "HOST_SELF_ACTIVE_RECEIVE_UNAVAILABLE",
      added: ["h-peer"],
    });

    const later = await runHostEdit(`
let conflict;
try { host._bindSelf({ provider: "other" }); } catch (error) { conflict = error.code; }
return { senders: host.self.activeReceive.list(), conflict };
`, { id: unbound.id });
    assert.deepEqual(later.value, { senders: ["h-peer"], conflict: "HOST_SELF_ALREADY_BOUND" });
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.inbox.history persists received mail, supports negative offsets, and filters by sender", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const senderA = await runHostEdit(`host.message(${JSON.stringify(target.id)}, "a-1"); host.message(${JSON.stringify(target.id)}, "a-2"); return host.id;`);
    const senderB = await runHostEdit(`host.message(${JSON.stringify(target.id)}, "b-1"); return host.id;`);

    const all = await runHostEdit(`return host.inbox.history({ offset: -2, limit: 10 });`, { id: target.id });
    assert.deepEqual(all.value, [
      { from: senderA.id, text: "a-2" },
      { from: senderB.id, text: "b-1" },
    ]);

    const filtered = await runHostEdit(`return host.inbox.history({ offset: 0, limit: 10, from: ${JSON.stringify(senderA.id)} });`, { id: target.id });
    assert.deepEqual(filtered.value, [
      { from: senderA.id, text: "a-1" },
      { from: senderA.id, text: "a-2" },
    ]);

    const claimed = await runHostEdit("return host.inbox.history({ offset: -3, limit: 3 });", { id: target.id });
    assert.deepEqual(claimed.value, [
      { from: senderA.id, text: "a-1" },
      { from: senderA.id, text: "a-2" },
      { from: senderB.id, text: "b-1" },
    ]);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.inbox.pendingCount can filter queued mail by sender flow id", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const senderA = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "from-a");`);
    const senderB = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "from-b");`);
    const result = await runHostEdit(`return {
      all: host.inbox.pendingCount(),
      a: host.inbox.pendingCount({ from: ${JSON.stringify(senderA.id)} }),
      b: host.inbox.pendingCount({ from: [${JSON.stringify(senderB.id)}] }),
    };`, { id: target.id });
    assert.deepEqual(result.value, { all: 2, a: 1, b: 1 });
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("Host internal cross-flow inbox listener can bind a reserved child mailbox before the child applies", async () => {
  const observer = await runHostEdit("return host.id;");
  const childId = "hcrossflowchild";
  const owner = await runHostEdit(`
const childId = ${JSON.stringify(childId)};
const observerId = ${JSON.stringify(observer.id)};
const armed = host._inboxOnMailForFlow(childId, (signal) => {
  host.message(observerId, "child-wake:" + signal.pending + ":" + signal.senders.join(","));
});
return { armed, pending: host._inboxPendingCountForFlow(childId) };
`);
  assert.equal(owner.value.pending, 0);
  assert.equal(owner.value.armed.id, childId);

  const sender = await runHostEdit(`return host.message(${JSON.stringify(childId)}, "parent correction");`);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const observed = await runHostEdit("return true;", { id: observer.id });
  assert.deepEqual(observed.mail, [{ from: owner.id, text: `child-wake:1:${sender.id}` }]);

  const cancelled = await runHostEdit(`return host._inboxOnMailForFlow(${JSON.stringify(childId)}, null);`, { id: owner.id });
  assert.equal(cancelled.value.cancelled, true);
  const child = await runHostEdit("return true;", { id: childId });
  assert.deepEqual(child.mail, [{ from: sender.id, text: "parent correction" }]);
});

test("host.inbox.onMail persists across delivery and later mail claims", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const receiver = await runHostEdit("return host.id;");
    await runHostEdit(`
const receiverId = ${JSON.stringify(receiver.id)};
host.inbox.onMail((signal) => host.message(receiverId, "persistent:" + signal.pending + ":" + signal.senders.join(",")));
return true;
`, { id: target.id });

    const firstSender = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "first");`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const firstWake = await runHostEdit("return true;", { id: receiver.id });
    assert.deepEqual(firstWake.mail, [{ from: target.id, text: `persistent:1:${firstSender.id}` }]);
    const firstClaim = await runHostEdit("return true;", { id: target.id });
    assert.deepEqual(firstClaim.mail, [{ from: firstSender.id, text: "first" }]);

    const secondSender = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "second");`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const secondWake = await runHostEdit("return true;", { id: receiver.id });
    assert.deepEqual(secondWake.mail, [{ from: target.id, text: `persistent:1:${secondSender.id}` }]);
    const secondClaim = await runHostEdit("return true;", { id: target.id });
    assert.deepEqual(secondClaim.mail, [{ from: secondSender.id, text: "second" }]);

    const cancelled = await runHostEdit("return host.inbox.onMail(null);", { id: target.id });
    assert.deepEqual(cancelled.value, { cancelled: true });
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.inbox.onMail does not fire after an active apply naturally claims the arriving mail", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const receiver = await runHostEdit("return host.id;");
    await runHostEdit(`
const receiverId = ${JSON.stringify(receiver.id)};
host.inbox.onMail(() => host.message(receiverId, "unexpected-wake"));
return true;
`, { id: target.id });

    const active = runHostEdit(`
await host.inbox.wait({ timeoutMs: 500 });
return "claimed-in-active-apply";
`, { id: target.id });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const sender = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "arrived-while-active");`);
    const claimed = await active;
    assert.equal(claimed.value, "claimed-in-active-apply");
    assert.deepEqual(claimed.mail, [{ from: sender.id, text: "arrived-while-active" }]);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const receiverResult = await runHostEdit("return true;", { id: receiver.id });
    assert.equal(receiverResult.mail, undefined);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.inbox.onMailAfterApply(null) cancels the armed hook", async () => {
  const target = await runHostEdit("return host.id;");
  await runHostEdit(`host.inbox.onMailAfterApply(() => {}); return true;`, { id: target.id });
  const cancelled = await runHostEdit(`return host.inbox.onMailAfterApply(null);`, { id: target.id });
  assert.deepEqual(cancelled.value, { cancelled: true });
});

test("onMailAfterApply survives later apply activity but cancels with warning when that active apply claims mail", { skip: missingRequirement("pwsh") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows timing fixture uses windows-pwsh");
    return;
  }
  try {
    const target = await runHostEdit("return host.id;");
    const receiver = await runHostEdit("return host.id;");
    await runHostEdit(`
const receiverId = ${JSON.stringify(receiver.id)};
host.inbox.onMailAfterApply((signal) => host.message(receiverId, "stale-wake:" + signal.pending));
return true;
`, { id: target.id });

    const continued = await runHostEdit("return 'continued work';", { id: target.id });
    assert.equal(continued.logs, undefined);
    const beforeClaim = readHostFlowApplyActivity(target.id);
    const claiming = runHostEdit(
      `await host.run({ on: "windows-pwsh", timeoutMs: 2000 }, "Start-Sleep -Milliseconds 250"); return "claiming";`,
      { id: target.id },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    const sender = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "mail while active");`);
    const claimed = await claiming;
    assert.equal(claimed.value, "claiming");
    assert.deepEqual(claimed.mail, [{ from: sender.id, text: "mail while active" }]);
    assert.deepEqual(claimed.logs, [
      "WARNING: automatically cancelled host.inbox.onMailAfterApply because this host_apply claimed queued mail for the same flow.",
    ]);
    const afterClaim = readHostFlowApplyActivity(target.id);
    assert.equal(afterClaim.mailClaimSequence, beforeClaim.mailClaimSequence + 1);
    assert.ok(afterClaim.lastMailClaimAt >= beforeClaim.lastMailClaimAt);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const receiverResult = await runHostEdit("return true;", { id: receiver.id });
    assert.equal(receiverResult.mail, undefined);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.inbox.onMailAfterApply fires for mail that arrives after the arming apply ended and does not consume it", async () => {
  try {
    const target = await runHostEdit("return host.id;");
    const receiver = await runHostEdit("return host.id;");
    await runHostEdit(`
const receiverId = ${JSON.stringify(receiver.id)};
host.inbox.onMailAfterApply(async (signal) => {
  host.message(receiverId, "wake:" + signal.pending);
});
return "armed";
`, { id: target.id });
    const sender = await runHostEdit(`return host.message(${JSON.stringify(target.id)}, "post-apply mail");`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const woke = await runHostEdit("return true;", { id: receiver.id });
    assert.deepEqual(woke.mail, [{ from: target.id, text: "wake:1" }]);
    const deliveredAfterWake = await runHostEdit("return true;", { id: target.id });
    assert.deepEqual(deliveredAfterWake.mail, [{ from: sender.id, text: "post-apply mail" }]);
    assert.equal(deliveredAfterWake.logs, undefined, "a hook that already fired is not auto-cancelled at later mail consumption");
    const consumed = await runHostEdit("return true;", { id: target.id });
    assert.equal(consumed.mail, undefined);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("each Host VM exposes an isolated non-enumerable String.prototype.seek", async () => {
  assert.equal(Object.prototype.hasOwnProperty.call(String.prototype, "seek"), false);
  try {
    const first = await runHostEdit(`
const descriptor = Object.getOwnPropertyDescriptor(String.prototype, "seek");
const projected = ${JSON.stringify("x".repeat(300) + "\nneedle context\n" + "y".repeat(300))}.seek("needle", { maxChars: 256 });
String.prototype.seek = () => "overridden";
return {
  projected,
  descriptor: {
    enumerable: descriptor.enumerable,
    writable: descriptor.writable,
    configurable: descriptor.configurable,
  },
  overridden: "value".seek("value"),
};
`);
    assert.match(first.value.projected, /needle context/);
    assert.ok(first.value.projected.length <= 256);
    assert.deepEqual(first.value.descriptor, { enumerable: false, writable: true, configurable: true });
    assert.equal(first.value.overridden, "overridden");

    const second = await runHostEdit('return { value: "fresh realm".seek("realm") };');
    assert.equal(second.value.value, "fresh realm");
    assert.equal(Object.prototype.hasOwnProperty.call(String.prototype, "seek"), false);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("Host file and process result strings can call seek directly", { skip: missingRequirement("git-bash") }, async (t) => {
  const dir = runtimeTempDir(t, "seek-results");
  const file = path.join(dir, "long.txt");
  fs.writeFileSync(file, `${"before\n".repeat(80)}file needle\n${"after\n".repeat(80)}`, "utf8");
  try {
    const result = await runHostEdit(`
const fileText = (await host.read(${JSON.stringify(file)})).text;
const run = await host.run({ on: ${JSON.stringify(LOCAL_ON)} }, "printf 'before\\nprocess needle\\nafter\\n'");
return {
  file: fileText.seek("file needle", { maxChars: 300 }),
  process: run.stdout.seek(/process needle/, { maxChars: 256 }),
};
`);
    assert.match(result.value.file, /file needle/);
    assert.match(result.value.process, /process needle/);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.writeBytes and host.readBytes preserve exact binary data", async (t) => {
  const dir = runtimeTempDir(t, "bytes");
  const file = path.join(dir, "blob.bin");
  const expected = [0, 1, 2, 10, 13, 127, 128, 255];
  try {
    const result = await runHostEdit(`
const input = Uint8Array.from(${JSON.stringify(expected)});
const write = await host.writeBytes(${JSON.stringify(file)}, input);
const output = await host.readBytes(${JSON.stringify(file)});
let textError = "";
try { await host.write(${JSON.stringify(path.join(dir, "bad.bin"))}, input); }
catch (error) { textError = error.message; }
return { write, output: Array.from(output), textError };
`);
    assert.equal(result.value.write.bytes, expected.length);
    assert.deepEqual(result.value.output, expected);
    assert.deepEqual([...fs.readFileSync(file)], expected);
    assert.match(result.value.textError, /body must be a string/i);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("seek validation errors retain the allocated Host flow id", async () => {
  let caught;
  try {
    await runHostEdit('return "abc".seek("", { maxChars: 256 });');
  } catch (error) {
    caught = error;
  } finally {
    await closeAllHostSessions("test done");
  }
  assert.ok(caught instanceof HostEditError);
  assert.match(caught.sessionId, /^h[0-9a-f]{8}$/);
  assert.match(caught.message, /must not be empty/);
});

test("host.run is one-shot: cwd does not continue to the next run", { skip: missingRequirement("pwsh") }, async (t) => {
  const dir = runtimeTempDir(t, "oneshot");
  const marker = path.basename(dir);
  try {
    const result = await runHostEdit(
      `
const moved = await host.run({ on: "windows-pwsh", cwd: ${JSON.stringify(dir)} }, "(Get-Location).Path");
const here = await host.run({ on: "windows-pwsh" }, "(Get-Location).Path");
return { moved: moved.stdout, stdout: here.stdout, status: here.status, on: here.on, via: here.via };
`,
    );
    assert.equal(result.value.status, 0);
    assert.equal(result.value.on, "windows-pwsh");
    assert.equal(result.value.via, "native");
    assert.match(String(result.value.moved), new RegExp(marker));
    assert.doesNotMatch(String(result.value.stdout), new RegExp(marker));
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.run returns bounded output and serialized JavaScript errors", async () => {
  const nodeExe = process.execPath;
  try {
    const result = await runHostEdit(`
host.profiles.register("node-test", {
  oneShot(command) {
    return { exe: ${JSON.stringify(nodeExe)}, args: ["-e", command] };
  },
});
host.profiles.register("missing-bin", {
  oneShot() {
    return { exe: "__missing_host_runtime_executable__" };
  },
});
const normal = await host.run({ on: "node-test" }, 'process.stdout.write("ok")');
const large = await host.run(
  { on: "node-test", maxOutputChars: 128 },
  'process.stdout.write("x".repeat(200000))',
);
const timeout = await host.run(
  { on: "node-test", timeoutMs: 20 },
  'setTimeout(() => {}, 200)',
);
const spawnError = await host.run({ on: "missing-bin" }, "ignored");
return { normal, large, timeout, spawnError };
`);

    assert.equal(result.value.normal.status, 0);
    assert.equal(result.value.normal.error, null);
    assert.equal(result.value.normal.timedOut, undefined);
    assert.equal(result.value.large.stdout.length, 128);
    assert.equal(result.value.large.stdoutTruncated, true);
    assert.equal(result.value.large.error, null);
    assert.equal(result.value.timeout.status, null);
    assert.equal(result.value.timeout.error.name, "TimeoutError");
    assert.equal(result.value.timeout.error.code, "HOST_COMMAND_TIMEOUT");
    assert.equal(result.value.timeout.error.timeoutMs, 20);
    assert.equal(result.value.timeout.timedOut, undefined);
    assert.equal(result.value.spawnError.status, null);
    assert.equal(result.value.spawnError.error.name, "Error");
    assert.equal(result.value.spawnError.error.code, "ENOENT");
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("persistent console exposes its terminal result across applies", { skip: missingRequirement("pwsh") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("persistent PowerShell fixture uses pwsh.exe");
    return;
  }
  let flowId = "";
  try {
    await assert.rejects(
      async () => {
        try {
          await runHostEdit(
            `await host.ns.console.run(
              { on: "windows-pwsh", timeoutMs: 500 },
              "Start-Sleep -Milliseconds 120; Write-Output delayed-result"
            );`,
            { timeoutMs: 20 },
          );
        } catch (error) {
          flowId = error.sessionId;
          throw error;
        }
      },
      /deadline exceeded/,
    );
    assert.ok(flowId);
    let observed = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      observed = await runHostEdit(
        `return { lastResult: host.ns.console.lastResult, output: host.ns.console.output };`,
        { id: flowId },
      );
      if (/delayed-result/.test(observed.value.lastResult?.stdout || "")) break;
    }
    assert.equal(observed.value.lastResult.status, 0);
    assert.equal(observed.value.lastResult.error, null);
    assert.equal(observed.value.lastResult.timedOut, undefined);
    assert.match(observed.value.lastResult.stdout, /delayed-result/);
    assert.match(observed.value.output, /delayed-result/);

    const timeout = await runHostEdit(
      `return await host.ns.console.run(
        "Start-Sleep -Milliseconds 200",
        { timeoutMs: 20 }
      );`,
      { id: flowId, timeoutMs: 1000 },
    );
    assert.equal(timeout.value.status, null);
    assert.equal(timeout.value.error.name, "TimeoutError");
    assert.equal(timeout.value.error.code, "HOST_COMMAND_TIMEOUT");
    assert.equal(timeout.value.timedOut, undefined);

    const terminal = await runHostEdit(`return host.ns.console.lastResult;`, { id: flowId });
    assert.deepEqual(terminal.value.error, timeout.value.error);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("Windows Bash and PowerShell profiles execute their locked syntax", { skip: missingRequirement("git-bash", "pwsh") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  try {
    const result = await runHostEdit(`
const bash = await host.run({ on: "windows-bash" }, "printf 'bash-ok\\n'");
const pwsh = await host.run({ on: "windows-pwsh" }, "Write-Output pwsh-ok");
let locked = "";
try { await host.run({ on: "windows-bash", shell: "pwsh" }, "pwd"); }
catch (error) { locked = error.message; }
return { bash, pwsh, locked, catalog: host.environments };
`);
    assert.equal(result.value.bash.status, 0);
    assert.equal(result.value.bash.stdout.trim(), "bash-ok");
    assert.equal(result.value.bash.on, "windows-bash");
    assert.equal(result.value.pwsh.status, 0);
    assert.equal(result.value.pwsh.stdout.trim(), "pwsh-ok");
    assert.equal(result.value.pwsh.on, "windows-pwsh");
    assert.match(result.value.locked, /locks shell/);
    assert.deepEqual(
      result.value.catalog.filter((item) => item.on.startsWith("windows-")).map((item) => item.on),
      ["windows-bash", "windows-pwsh", "windows-pwsh-admin"],
    );
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("windows-bash raw bang preserves payloads beyond the Git Bash argv limit", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Git Bash argv truncation is Windows-specific");
    return;
  }
  const body = "x".repeat(12_000);
  try {
    const result = await runHostEdit([
      "! windows-bash run r",
      "cat <<'HOST_LONG_PAYLOAD' | wc -c",
      body,
      "HOST_LONG_PAYLOAD",
      "! <EOF>",
      "return r;",
    ].join("\n"));
    assert.equal(result.value.status, 0);
    assert.equal(result.value.stderr, "");
    assert.equal(Number(result.value.stdout.trim()), body.length + 1);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("windows-pwsh-admin is built-in, console-only, and raw-bang-execution-only", { skip: missingRequirement("pwsh") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  const catalog = await runHostEdit(`return host.profiles.get("windows-pwsh-admin");`);
  assert.equal(catalog.value.on, "windows-pwsh-admin");
  assert.equal(catalog.value.dynamic, false);
  assert.deepEqual(catalog.value.capabilities, ["console"]);

  for (const source of [
    `await host.run({ on: "windows-pwsh-admin" }, "whoami");`,
    `await host.ns.console.run({ on: "windows-pwsh-admin" }, "whoami");`,
  ]) {
    await assert.rejects(
      () => runHostEdit(source),
      (error) =>
        /raw-bang-console-only|raw-bang-console/.test(error.message)
        && /host\.ns\.admin = await host\.open/.test(error.message)
        && /! host\.ns\.admin/.test(error.message)
        && /do not issue another UAC request/.test(error.message),
    );
  }
});

test("run and console results suggest raw bang on shell parse failures, but raw bang itself does not", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows Bash fixture is available only on Windows");
    return;
  }
  const broken = `printf "unterminated`;
  try {
    const shot = await runHostEdit(
      `return await host.run({ on: "windows-bash" }, ${JSON.stringify(broken)});`,
    );
    assert.notEqual(shot.value.status, 0);
    assert.match(shot.value.hint, /raw bang run\/console cell/);

    const consoleResult = await runHostEdit(
      `return await host.ns.console.run({ on: "windows-bash" }, ${JSON.stringify(broken)});`,
    );
    assert.notEqual(consoleResult.value.status, 0);
    assert.match(consoleResult.value.hint, /raw bang run\/console cell/);

    const bang = await runHostEdit(
      ["! windows-bash run r", broken, "! <EOF>", "return r;"].join("\n"),
    );
    assert.notEqual(bang.value.status, 0);
    assert.equal(bang.value.hint, undefined);

    const ok = await runHostEdit(`return await host.run({ on: "windows-bash" }, "printf ok");`);
    assert.equal(ok.value.status, 0);
    assert.equal(ok.value.hint, undefined);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("apply sandbox provides apply-scoped setTimeout and clearTimeout", async () => {
  let flowId = "";
  try {
    const first = await runHostEdit(`
const cancelled = setTimeout(() => { host.ns.cancelledTimerRan = true; }, 10);
clearTimeout(cancelled);
const awaited = await new Promise((resolve) => setTimeout(() => resolve("timer-ok"), 15));
setTimeout(() => { host.ns.lateTimerRan = true; }, 60);
return { awaited, timerType: typeof setTimeout, clearType: typeof clearTimeout };
`);
    flowId = first.id;
    assert.equal(first.value.awaited, "timer-ok");
    assert.equal(first.value.timerType, "function");
    assert.equal(first.value.clearType, "function");
    await new Promise((resolve) => setTimeout(resolve, 90));
    const later = await runHostEdit(
      "return { cancelled: host.ns.cancelledTimerRan === true, late: host.ns.lateTimerRan === true };",
      { id: flowId },
    );
    assert.deepEqual(later.value, { cancelled: false, late: false });
  } finally {
    if (flowId) await closeAllHostSessions("test done");
  }
});

test("an exception thrown by an apply-scoped timer fails the apply instead of escaping the Host process", async () => {
  await assert.rejects(
    () =>
      runHostEdit(`
setTimeout(() => { throw new Error("timer-boom"); }, 5);
await new Promise(() => {});
`),
    /timer-boom/,
  );
  await closeAllHostSessions("test done");
});

test("windows-bash workspace accepts native Git Bash /c/... drive spelling", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Git Bash drive spelling is Windows-specific");
    return;
  }
  const match = process.cwd().match(/^([A-Za-z]):[\\/](.*)$/);
  if (!match) {
    t.skip("test cwd is not on a Windows drive");
    return;
  }
  const gitBashCwd = `/${match[1].toLowerCase()}/${match[2].replace(/\\/g, "/")}`;
  try {
    const result = await runHostEdit(`
host.workspace.set({ on: "windows-bash", cwd: ${JSON.stringify(gitBashCwd)} });
const here = await host.run({ on: "windows-bash" }, "pwd");
return { workspace: host.workspace.get(), here: here.stdout.trim() };
`);
    assert.equal(path.win32.normalize(result.value.workspace), path.win32.normalize(process.cwd()));
    assert.equal(result.value.here.toLowerCase(), gitBashCwd.toLowerCase());
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.doc(\"profiles\") exposes advanced profile guidance while README keeps common built-ins inline", { skip: missingRequirement("wsl") }, async () => {
  const result = await runHostEdit(`return {
    doc: host.doc("profiles"),
    alias: typeof host.profiles.doc,
    topics: host.doc(),
    profiles: host.profiles.list()
  };`);
  assert.equal(result.value.alias, "undefined");
  assert.match(result.value.topics, /host\.doc\("tasks"\)/);
  assert.match(result.value.doc, /# Host profiles/);
  assert.match(result.value.doc, /HostLink-connected profiles/);
  assert.match(result.value.doc, /Run Package|package execution context/);
  assert.ok(result.value.profiles.some((profile) => profile.on === "windows-bash"));
  assert.ok(result.value.profiles.some((profile) => profile.on === "windows-pwsh"));
  assert.ok(result.value.profiles.some((profile) => profile.on.startsWith("wsl-")));

  const readme = fs.readFileSync(new URL("../skills/host-console.md", import.meta.url), "utf8");
  assert.match(readme, /`windows-bash`/);
  assert.match(readme, /`windows-pwsh`/);
  assert.match(readme, /`wsl-<distro>`/);
  assert.match(readme, /host\.doc\("profiles"\)/);
  assert.doesNotMatch(readme, /\/host-link\/exec\.wl\?profile=/);
});

test("host.doc failures expose the topic error and discovery names through apply", async () => {
  await assert.rejects(runHostEdit('return host.doc("../secrets.env");'), (error) => {
    assert.equal(error.code, "HOST_DOC_TOPIC_UNKNOWN");
    assert.ok(error.details.topics.includes("profiles"));
    return true;
  });
});

test("host.profiles.inject caches helper source under .cache/profile and reuses state", async () => {
  const helper = "runtime-inject-test-helper";
  const cacheDir = new URL(`../.cache/profile/${helper}/`, import.meta.url);
  fs.rmSync(cacheDir, { recursive: true, force: true });
  let flowId = "";
  try {
    const first = await runHostEdit(`
host.profiles.register("inject-js", {
  async execute(source) {
    try { return { status: 0, value: await eval(source) }; }
    catch (error) { return { status: 1, error }; }
  },
});
const source = "async ({ cache }) => { const n = Number(cache.n || 0) + 1; return { cache: { n }, value: { n } }; }";
const injected = await host.profiles.inject("inject-js", { helper: "runtime-inject-test-helper", source });
return injected;
`);
    flowId = first.id;
    assert.equal(first.value.cacheDir, ".cache/profile/runtime-inject-test-helper");
    assert.equal(first.value.source, "updated");
    assert.deepEqual(first.value.value, { n: 1 });

    const second = await runHostEdit(
      `const injected = await host.profiles.inject("inject-js", { helper: "runtime-inject-test-helper" }); return injected;`,
      { id: flowId },
    );
    assert.equal(second.value.source, "cached");
    assert.deepEqual(second.value.value, { n: 2 });
  } finally {
    if (flowId) await runHostEdit("await host.close(); return true;", { id: flowId }).catch(() => {});
    fs.rmSync(cacheDir, { recursive: true, force: true });
    await closeAllHostSessions("test done");
  }
});

test("connected interactive profiles auto-inject a first-field cached helper exactly once per connection", async () => {
  const on = "runtimeautoinject-js";
  const helperDir = new URL("../.cache/profile/runtimeautoinject/", import.meta.url);
  fs.rmSync(helperDir, { recursive: true, force: true });
  fs.mkdirSync(helperDir, { recursive: true });
  fs.writeFileSync(new URL("helper.js", helperDir), `async ({ cache }) => {
    globalThis.helperLoads = Number(globalThis.helperLoads || 0) + 1;
    return { cache: { loads: globalThis.helperLoads }, value: { loads: globalThis.helperLoads } };
  }`, "utf8");
  const realm = { globalThis: null };
  realm.globalThis = realm;
  const context = vm.createContext(realm);
  const connectionId = "runtime-auto-inject-test";
  attachConnectedProfile(on, {
    async execute(source) {
      try { return { status: 0, value: await vm.runInContext(source, context) }; }
      catch (error) { return { status: 1, error }; }
    },
  }, { connectionId, kind: "interactive", language: "javascript" });
  try {
    const first = await runHostEdit(`return await host.run({ on: "${on}" }, "({ helperLoads: globalThis.helperLoads || 0 })");`);
    assert.deepEqual(first.value.value, { helperLoads: 1 });
    const second = await runHostEdit(`return await host.run({ on: "${on}" }, "({ helperLoads: globalThis.helperLoads || 0 })");`, { id: first.id });
    assert.deepEqual(second.value.value, { helperLoads: 1 });
    const state = JSON.parse(fs.readFileSync(new URL("state.json", helperDir), "utf8"));
    assert.deepEqual(state, { loads: 1 });
  } finally {
    detachConnectedProfile(on, connectionId);
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
});

test("auto-inject failure blocks the user command and gives the agent a repair trail", async () => {
  const on = "runtimebrokenhelper-js";
  const helperDir = new URL("../.cache/profile/runtimebrokenhelper/", import.meta.url);
  fs.rmSync(helperDir, { recursive: true, force: true });
  fs.mkdirSync(helperDir, { recursive: true });
  fs.writeFileSync(new URL("helper.js", helperDir), `async () => { throw new Error("locator drifted"); }`, "utf8");
  fs.writeFileSync(new URL("state.json", helperDir), JSON.stringify({ bindings: { oldService: { moduleId: "608830", confidence: 0.81 } } }), "utf8");
  const realm = { globalThis: null, userCommandRan: false };
  realm.globalThis = realm;
  const context = vm.createContext(realm);
  const connectionId = "runtime-broken-helper-test";
  attachConnectedProfile(on, {
    async execute(source) {
      try { return { status: 0, value: await vm.runInContext(source, context) }; }
      catch (error) { return { status: 1, error }; }
    },
  }, { connectionId, kind: "interactive", language: "javascript" });
  try {
    const result = await runHostEdit(`return await host.run({ on: "${on}" }, "globalThis.userCommandRan = true");`);
    assert.equal(result.value.error.code, "PROFILE_HELPER_AUTO_INJECT");
    assert.match(result.value.error.message, /previous helper implementation/i);
    assert.match(result.value.error.message, /608830/);
    assert.match(result.value.hint, /preserve working locator knowledge/i);
    assert.equal(realm.userCommandRan, false);

    const repair = await runHostEdit(`
const source = "async ({ cache }) => { globalThis.helperRepaired = true; return { cache: { repaired: true }, value: { repaired: true } }; }";
return await host.profiles.inject("${on}", { source });
`, { id: result.id });
    assert.deepEqual(repair.value.value, { repaired: true });
    const retried = await runHostEdit(`return await host.run({ on: "${on}" }, "globalThis.userCommandRan = true; ({ repaired: globalThis.helperRepaired, ran: globalThis.userCommandRan })");`, { id: result.id });
    assert.deepEqual(retried.value.value, { repaired: true, ran: true });
  } finally {
    detachConnectedProfile(on, connectionId);
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
});

test("flow-local profiles route run, console, and bang through a registered execution adapter", { skip: missingRequirement("pwsh") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("dynamic PowerShell fixture uses pwsh.exe");
    return;
  }
  let flowId = "";
  try {
    const first = await runHostEdit(`
const p = host.profiles.protocols.pwsh;
const registered = host.profiles.register("local-ps", {
  description: "test adapter over local pwsh",
  oneShot(command, context) {
    return {
      exe: "pwsh.exe",
      args: ["-NoLogo", "-NoProfile", "-Command", "-"],
      stdin: p.wrap(command, context.cwd),
    };
  },
  console: {
    ...p,
    spawn() {
      return ["pwsh.exe", "-NoLogo", "-NoProfile", "-EncodedCommand", p.hostCommandEncoded];
    },
  },
});
const one = await host.run({ on: "local-ps" }, "Write-Output dynamic-run");
const cwd = await host.run({ on: "local-ps", cwd: "C:/Windows" }, "(Get-Location).Path");
const sh = await host.open({ on: "local-ps" });
host.ns.dynamic = sh;
const two = await sh.run("$global:DynamicValue = 41; Write-Output dynamic-console");
return { registered, one, cwd, two, listed: host.profiles.list().find((x) => x.on === "local-ps") };
`);
    flowId = first.id;
    assert.deepEqual(first.value.registered.capabilities, ["run", "console"]);
    assert.equal(first.value.one.status, 0);
    assert.match(first.value.one.stdout, /dynamic-run/);
    assert.equal(first.value.cwd.status, 0);
    assert.match(first.value.cwd.stdout, /C:\\Windows/i);
    assert.equal(first.value.two.status, 0);
    assert.match(first.value.two.stdout, /dynamic-console/);
    assert.equal(first.value.listed.dynamic, true);

    const second = await runHostEdit(
      `
const persisted = await host.ns.dynamic.run("Write-Output ($global:DynamicValue + 1)");
let filesError = "";
try { await host.write({ on: "local-ps" }, "C:/nope.txt", "x"); }
catch (error) { filesError = error.message; }
return { persisted, filesError, listed: host.environments.some((x) => x.on === "local-ps") };
`,
      { id: first.id },
    );
    assert.equal(second.value.persisted.status, 0);
    assert.match(second.value.persisted.stdout, /42/);
    assert.match(second.value.filesError, /does not provide files/);
    assert.equal(second.value.listed, true);

    const bang = await runHostEdit(
      `
! local-ps run shot
Write-Output dynamic-bang
! <EOF>
return { stdout: shot.stdout, status: shot.status };
`,
      { id: first.id },
    );
    assert.equal(bang.value.status, 0);
    assert.match(bang.value.stdout, /dynamic-bang/);

    await assert.rejects(
      () => runHostEdit(`await host.run({ on: "local-ps" }, "Write-Output leak"); return true;`),
      /unknown environment|not an environment/,
    );
  } finally {
    if (flowId) await runHostEdit("await host.close(); return true;", { id: flowId }).catch(() => {});
    await closeAllHostSessions("test done");
  }
});

test("a flow-local console profile can adapt a REPL without declaring a shell or transport kind", async () => {
  let flowId = "";
  try {
    const first = await runHostEdit(`
const node = host.profiles.protocols.node;
host.profiles.register("node-repl", {
  description: "Node interactive REPL adapter",
  console: {
    ...node,
    spawn() { return [${JSON.stringify(process.execPath)}, "-i"]; },
  },
});
const repl = await host.open({ on: "node-repl" });
host.ns.repl = repl;
const firstValue = await repl.run("globalThis.hostValue = 40; hostValue + 2");
const failed = await repl.run("throw new Error('node-frame-failure')");
return { firstValue, failed, profile: host.profiles.get("node-repl") };
`);
    flowId = first.id;
    assert.equal(first.value.firstValue.status, 0);
    assert.match(first.value.firstValue.stdout, /42/);
    assert.equal(first.value.failed.status, 1);
    assert.deepEqual(first.value.profile.capabilities, ["console"]);

    const second = await runHostEdit(
      `const value = await host.ns.repl.run("hostValue + 2"); return value;`,
      { id: first.id },
    );
    assert.equal(second.value.status, 0);
    assert.match(second.value.stdout, /42/);
  } finally {
    if (flowId) await runHostEdit("await host.close(); return true;", { id: flowId }).catch(() => {});
    await closeAllHostSessions("test done");
  }
});

test("Python framing helper preserves REPL globals and reports completion status", async (t) => {
  const pythonExe = process.platform === "win32" ? "python" : "python3";
  const probe = spawnSync(pythonExe, ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.status !== 0) {
    t.skip(`${pythonExe} is not available`);
    return;
  }
  let flowId = "";
  try {
    const first = await runHostEdit(`
const python = host.profiles.protocols.python;
host.profiles.register("python-repl", {
  console: {
    ...python,
    spawn() { return [${JSON.stringify(pythonExe)}, "-i", "-q"]; },
  },
});
const repl = await host.open({ on: "python-repl" });
host.ns.python = repl;
const assigned = await repl.run("host_value = 40");
const value = await repl.run("host_value + 2");
const failed = await repl.run("raise RuntimeError('python-frame-failure')");
return { assigned, value, failed };
`);
    flowId = first.id;
    assert.equal(first.value.assigned.status, 0);
    assert.equal(first.value.value.status, 0);
    assert.match(first.value.value.stdout, /42/);
    assert.equal(first.value.failed.status, 1);
  } finally {
    if (flowId) await runHostEdit("await host.close(); return true;", { id: flowId }).catch(() => {});
    await closeAllHostSessions("test done");
  }
});

test("SSH helpers build Bash and PowerShell adapters from config aliases or host options", async () => {
  try {
    const result = await runHostEdit(`
const fromConfig = host.profiles.helpers.ssh.bash("gpu-lab");
const bashShot = fromConfig.oneShot("pwd", { cwd: "/srv/app" });
const bashConsole = fromConfig.console.spawn();
const win = host.profiles.helpers.ssh.pwsh({
  host: "10.0.0.8",
  user: "alice",
  port: 2222,
  identityFile: "C:/keys/lab",
  proxyJump: "jump",
  sshArgs: ["-o", "BatchMode=yes"],
});
const pwshShot = win.oneShot("Get-Location", { cwd: "C:/work" });
const pwshConsole = win.console.spawn();
const registered = host.profiles.register("gpu-lab", fromConfig);
return { bashShot, bashConsole, pwshShot, pwshConsole, registered };
`);
    assert.equal(result.value.bashShot.exe, "ssh");
    assert.deepEqual(result.value.bashShot.args, ["-T", "gpu-lab", "bash", "-s"]);
    assert.match(result.value.bashShot.stdin, /cd '\/srv\/app' && pwd/);
    assert.deepEqual(result.value.bashConsole, ["ssh", "-T", "gpu-lab", "bash", "--login"]);
    assert.deepEqual(result.value.registered.capabilities, ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"]);

    const args = result.value.pwshShot.args;
    assert.deepEqual(args.slice(0, 12), [
      "-p", "2222", "-i", "C:/keys/lab", "-J", "jump", "-l", "alice", "-o", "BatchMode=yes", "-T", "10.0.0.8",
    ]);
    assert.deepEqual(args.slice(12, 16), ["pwsh", "-NoLogo", "-NoProfile", "-EncodedCommand"]);
    const stdinBootstrap = Buffer.from(args[16], "base64").toString("utf16le");
    assert.match(stdinBootstrap, /\[Console\]::In\.ReadToEnd\(\)/);
    assert.match(stdinBootstrap, /\[ScriptBlock\]::Create\(\$source\)/);
    assert.match(result.value.pwshShot.stdin, /Set-Location -LiteralPath 'C:\/work'/);
    assert.ok(result.value.pwshConsole.includes("-EncodedCommand"));
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("flow-local profile fileOps route exact bytes through host file APIs", async () => {
  try {
    const result = await runHostEdit([
      "const files = new Map();",
      "const adapter = {",
      "  fileOps: {",
      "    async read(path) { const bytes = files.get(String(path)); if (!bytes) throw new Error(\"missing\"); const text = Array.from(bytes, (b) => String.fromCharCode(b)).join(\"\"); return { path: String(path), text, bytes: bytes.length }; },",
      "    async readBytes(path) { const bytes = files.get(String(path)); if (!bytes) throw new Error(\"missing\"); return new Uint8Array(bytes); },",
      "    async write(path, body) { const bytes = Uint8Array.from(Array.from(String(body), (ch) => ch.charCodeAt(0))); files.set(String(path), bytes); return { path: String(path), bytes: bytes.length }; },",
      "    async writeBytes(path, body) { const bytes = new Uint8Array(body); files.set(String(path), bytes); return { path: String(path), bytes: bytes.length }; },",
      "    async patch() { return { added: [], modified: [], deleted: [] }; },",
      "  },",
      "};",
      "const registered = host.profiles.register(\"memory-files\", adapter);",
      "const input = Uint8Array.from([0,1,2,10,13,127,128,255]);",
      "const write = await host.writeBytes({ on: \"memory-files\" }, \"/virtual/blob.bin\", input);",
      "const output = await host.readBytes({ on: \"memory-files\" }, \"/virtual/blob.bin\");",
      "await host.write({ on: \"memory-files\" }, \"/virtual/text.txt\", \"alpha\\nbeta\\n\");",
      "const text = await host.read({ on: \"memory-files\" }, \"/virtual/text.txt\");",
      "return { registered, write, output: Array.from(output), text };",
    ].join("\n"));
    assert.deepEqual(result.value.registered.capabilities, ["read", "readBytes", "write", "writeBytes", "patch"]);
    assert.equal(result.value.write.bytes, 8);
    assert.deepEqual(result.value.output, [0,1,2,10,13,127,128,255]);
    assert.equal(result.value.text.text, "alpha\nbeta\n");
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("SSH PowerShell one-shot bootstrap executes multiline stdin as one script", async (t) => {
  if (process.platform !== "win32") {
    t.skip("PowerShell executable probe is Windows-only");
    return;
  }
  const probe = spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], {
    encoding: "utf8",
  });
  if (probe.error?.code === "ENOENT") {
    t.skip("pwsh is not installed");
    return;
  }
  assert.equal(probe.status, 0, probe.stderr);

  const result = await runHostEdit(`
const adapter = host.profiles.helpers.ssh.pwsh("unused-target");
const ok = adapter.oneShot("[pscustomobject]@{\\n  A = 1\\n  B = 2\\n} | ConvertTo-Json -Compress", { cwd: "" });
const fail = adapter.oneShot("Write-Output before\\nthrow 'boom'", { cwd: "" });
return { ok, fail };
`);

  const runLocally = (shot) => {
    const pwshIndex = shot.args.indexOf("pwsh");
    assert.notEqual(pwshIndex, -1);
    return spawnSync("pwsh", shot.args.slice(pwshIndex + 1), {
      input: shot.stdin,
      encoding: "utf8",
    });
  };

  const ok = runLocally(result.value.ok);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /{"A":1,"B":2}/);

  const fail = runLocally(result.value.fail);
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /before/);
  assert.match(fail.stderr, /boom/);
});

test("bang run executes exact multiline Bash and PowerShell payloads and binds results", { skip: missingRequirement("git-bash", "pwsh") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  try {
    const source = [
      "! windows-bash run bashShot",
      "printf '%s\\n' '\"double\"' \"'single'\" 'C:\\Temp\\x' \"`printf backtick`\" \"$(printf substitution)\" '${literal}'",
      "! <EOF>",
      "! windows-pwsh run pwshShot",
      "$value = 'C:\\Temp\\x'",
      "Write-Output \"pwsh:${value}:`$literal\"",
      "! <EOF>",
      "return { bashShot, pwshShot };",
    ].join("\n");
    const result = await runHostEdit(source);
    assert.equal(result.value.bashShot.status, 0);
    assert.match(result.value.bashShot.stdout, /backtick/);
    assert.match(result.value.bashShot.stdout, /substitution/);
    assert.match(result.value.bashShot.stdout, /\$\{literal\}/);
    assert.equal(result.value.pwshShot.status, 0);
    assert.match(result.value.pwshShot.stdout, /pwsh:C:\\Temp\\x:\$literal/);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("bang run without a target returns a bounded implicit run record", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  try {
    const result = await runHostEdit(
      "! windows-bash run\nprintf 'implicit-out\\n'; printf 'implicit-err\\n' >&2\n! <EOF>\nreturn 'after-run';",
    );
    assert.equal(result.value, "after-run");
    assert.equal(result.unboundResults.length, 1);
    assert.match(result.unboundResults[0].ref, /bang\[1\]@L1 run windows-bash/);
    assert.equal(result.unboundResults[0].status, 0);
    assert.match(result.unboundResults[0].stdout, /implicit-out/);
    assert.match(result.unboundResults[0].stderr, /implicit-err/);
    assert.equal(result.unboundResults[0].stdoutTruncated, false);
    assert.equal(result.unboundResults[0].stderrTruncated, false);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("one unbound bang cell shares an 8k text budget across stdout and stderr", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  try {
    const result = await runHostEdit(
      "! windows-bash run\nprintf 'OUT-HEAD-'; printf '%09000d' 0; printf '%s\\n' '-OUT-TAIL'; printf 'ERR-HEAD-' >&2; printf '%09000d' 0 >&2; printf '%s\\n' '-ERR-TAIL' >&2\n! <EOF>\nreturn true;",
    );
    const implicit = result.unboundResults[0];
    assert.equal(implicit.status, 0);
    assert.equal(implicit.stdout.length + implicit.stderr.length <= 8_000, true);
    assert.match(implicit.stdout, /^OUT-HEAD-/);
    assert.match(implicit.stdout, /<middle omitted>/);
    assert.match(implicit.stdout, /-OUT-TAIL\r?\n?$/);
    assert.match(implicit.stderr, /^ERR-HEAD-/);
    assert.match(implicit.stderr, /<middle omitted>/);
    assert.match(implicit.stderr, /-ERR-TAIL\r?\n?$/);
    assert.equal(implicit.stdoutChars > implicit.stdout.length, true);
    assert.equal(implicit.stderrChars > implicit.stderr.length, true);
    assert.equal(implicit.stdoutTruncated, true);
    assert.equal(implicit.stderrTruncated, true);
    assert.equal(implicit.stdoutOmittedChars > 0, true);
    assert.equal(implicit.stderrOmittedChars > 0, true);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("multiple unbound bang cells share a 16k apply text budget", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  try {
    const result = await runHostEdit(
      [
        "! windows-bash run",
        "printf 'A-HEAD-'; printf '%09000d' 0; printf '%s\\n' '-A-TAIL'",
        "! <EOF>",
        "! windows-bash run",
        "printf 'B-HEAD-'; printf '%09000d' 0; printf '%s\\n' '-B-TAIL'",
        "! <EOF>",
        "! windows-bash run",
        "printf 'C-HEAD-'; printf '%09000d' 0; printf '%s\\n' '-C-TAIL'",
        "! <EOF>",
        "return true;",
      ].join("\n"),
    );
    assert.equal(result.unboundResults.length, 3);
    const textChars = result.unboundResults.reduce(
      (sum, item) => sum + item.stdout.length + item.stderr.length,
      0,
    );
    assert.equal(textChars <= 16_000, true);
    for (const item of result.unboundResults) {
      assert.equal(item.stdout.length + item.stderr.length <= 8_000, true);
      assert.equal(item.stdoutTruncated, true);
      assert.match(item.stdout, /<middle omitted>/);
    }
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("bang console creates, reuses, and persists only host.ns targets across applies", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  try {
    const first = await runHostEdit(
      [
        "! windows-bash console dev firstRun",
        "printf 'first\\n'",
        "! <EOF>",
        "! dev",
        "printf 'second\\n'",
        "! <EOF>",
        "host.ns.saved = dev;",
        "return { on: dev.on, output: dev.output, firstRun };",
      ].join("\n"),
    );
    assert.equal(first.value.on, "windows-bash");
    assert.match(first.value.output, /first/);
    assert.match(first.value.output, /second/);
    assert.equal(first.value.firstRun.status, 0);
    assert.match(first.value.firstRun.stdout, /first/);
    assert.equal(first.unboundResults.length, 1);
    assert.match(first.unboundResults[0].ref, /bang\[2\].*console/);
    assert.match(first.unboundResults[0].stdout, /second/);

    const second = await runHostEdit(
      [
        "! windows-bash console host.ns.saved thirdRun",
        "printf 'third\\n'",
        "! <EOF>",
        "! host.ns.saved fourthRun",
        "printf 'fourth\\n'",
        "! <EOF>",
        "return { on: host.ns.saved.on, output: host.ns.saved.output, localGone: typeof dev, thirdRun, fourthRun };",
      ].join("\n"),
      { id: first.id },
    );
    assert.equal(second.value.on, "windows-bash");
    assert.match(second.value.output, /third/);
    assert.match(second.value.output, /fourth/);
    assert.equal(second.value.localGone, "undefined");
    assert.equal(second.value.thirdRun.status, 0);
    assert.match(second.value.thirdRun.stdout, /third/);
    assert.equal(second.value.fourthRun.status, 0);
    assert.match(second.value.fourthRun.stdout, /fourth/);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("bang console rejects missing, non-console, mismatched, and closed targets", { skip: missingRequirement("git-bash", "pwsh") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  try {
    await assert.rejects(
      () => runHostEdit("! missing\npwd\n! <EOF>"),
      /bang console target missing does not exist/,
    );
    await assert.rejects(
      () => runHostEdit("host.ns.bad = {};\n! host.ns.bad\npwd\n! <EOF>"),
      /is not a Host console/,
    );

    const first = await runHostEdit(
      "! windows-bash console host.ns.dev\npwd\n! <EOF>\nreturn host.ns.dev.on;",
    );
    await assert.rejects(
      () =>
        runHostEdit("! windows-pwsh console host.ns.dev\nGet-Location\n! <EOF>", {
          id: first.id,
        }),
      /uses "windows-bash", not "windows-pwsh"/,
    );
    await runHostEdit("await host.ns.dev.close(); return true;", { id: first.id });
    await assert.rejects(
      () => runHostEdit("! host.ns.dev\npwd\n! <EOF>", { id: first.id }),
      /closed/,
    );
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("bang parsing is side-effect free and a failed bang call stops later JavaScript", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  let syntaxId = "";
  await assert.rejects(
    () => runHostEdit("host.ns.touched = true;\n! windows-bash run result\necho no eof"),
    (error) => {
      syntaxId = error.sessionId;
      return error instanceof HostEditError && /bang syntax at line 2: missing ! <EOF>/.test(error.message);
    },
  );
  const untouched = await runHostEdit("return typeof host.ns.touched;", { id: syntaxId });
  assert.equal(untouched.value, "undefined");

  let flowId = "";
  try {
    await runHostEdit(
      [
        "host.ns.after = false;",
        "! windows-bash write relative-without-workspace.txt",
        "body",
        "! <EOF>",
        "host.ns.after = true;",
      ].join("\n"),
    );
  } catch (error) {
    flowId = error.sessionId;
    assert.match(error.message, /workspace/i);
  }
  assert.ok(flowId);
  const stopped = await runHostEdit("return host.ns.after;", { id: flowId });
  assert.equal(stopped.value, false);
  await closeAllHostSessions("test done");
});

test("windows-bash persistent session stays on its locked profile", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  const dir = runtimeTempDir(t, "git-bash");
  const marker = path.basename(dir);
  try {
    const first = await runHostEdit(`
const sh = await host.open({ on: "windows-bash", cwd: ${JSON.stringify(dir)} });
host.ns.gitbash = sh;
const here = await sh.run("pwd");
return { profile: sh.profile, shell: sh.shell, status: here.status, stdout: here.stdout };
`);
    assert.equal(first.value.profile, "windows-bash");
    assert.equal(first.value.shell, "bash");
    assert.equal(first.value.status, 0);
    assert.match(first.value.stdout, new RegExp(marker));

    const second = await runHostEdit(`
const here = await host.ns.gitbash.run("pwd");
return { profile: host.ns.gitbash.profile, status: here.status, stdout: here.stdout };
`, { id: first.id });
    assert.equal(second.value.profile, "windows-bash");
    assert.equal(second.value.status, 0);
    assert.match(second.value.stdout, new RegExp(marker));
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.ns.console persists cwd; host.ns bag persists; JS locals do not", { skip: missingRequirement("pwsh") }, async (t) => {
  const dir = runtimeTempDir(t, "ns");
  const marker = path.basename(dir);
  try {
    const first = await runHostEdit(
      `
n = 41;
host.ns.flag = 7;
const here = await host.ns.console.run({ on: "windows-pwsh", cwd: ${JSON.stringify(dir)} }, ${JSON.stringify(pwdLine())});
return { n, flag: host.ns.flag, stdout: here.stdout, status: here.status };
`,
    );
    assert.equal(first.value.n, 41);
    assert.equal(first.value.flag, 7);
    assert.equal(first.value.status, 0);
    assert.match(String(first.value.stdout), new RegExp(marker));

    const second = await runHostEdit(
      `
const here = await host.ns.console.run(${JSON.stringify(pwdLine())});
return { nType: typeof n, flag: host.ns.flag, stdout: here.stdout, output: host.ns.console.output };
`,
      { id: first.id },
    );
    assert.equal(second.id, first.id);
    assert.equal(second.value.nType, "undefined");
    assert.equal(second.value.flag, 7);
    assert.match(String(second.value.stdout), new RegExp(marker));
    assert.match(String(second.value.output), new RegExp(marker));

    const other = await runHostEdit(`return { flag: host.ns.flag, flagType: typeof host.ns.flag };`);
    assert.notEqual(other.id, first.id);
    assert.equal(other.value.flagType, "undefined");
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.open extras close when the apply returns; namespace console does not", { skip: missingRequirement("pwsh") }, async () => {
  try {
    const first = await runHostEdit(`
const sh = await host.open({ on: "windows-pwsh" });
await host.ns.console.run({ on: "windows-pwsh" }, ${JSON.stringify(pwdLine())});
const listed = host.list().map((item) => item.id);
return { extraId: sh.id, consoleId: host.ns.console.id, listed };
`);
    assert.ok(first.value.listed.includes(first.value.extraId));
    assert.ok(first.value.listed.includes(first.value.consoleId));

    const second = await runHostEdit(`return host.list().map((item) => item.id);`, { id: first.id });
    assert.equal(second.value.includes(first.value.extraId), false);
    assert.ok(second.value.includes(first.value.consoleId));
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.open hung on host.ns survives; unhung extra does not", { skip: missingRequirement("pwsh") }, async (t) => {
  const dir = runtimeTempDir(t, "hung");
  const marker = path.basename(dir);
  try {
    const first = await runHostEdit(`
const kept = await host.open({ on: "windows-pwsh", cwd: ${JSON.stringify(dir)} });
const dropped = await host.open({ on: "windows-pwsh" });
host.ns.dev = kept;
const here = await kept.run(${JSON.stringify(pwdLine())});
return { keptId: kept.id, droppedId: dropped.id, stdout: here.stdout, status: here.status };
`);
    assert.equal(first.value.status, 0);
    assert.match(String(first.value.stdout), new RegExp(marker));

    const second = await runHostEdit(
      `
const here = await host.ns.dev.run(${JSON.stringify(pwdLine())});
return { keptId: host.ns.dev.id, stdout: here.stdout, listed: host.list().map((item) => item.id) };
`,
      { id: first.id },
    );
    assert.equal(second.value.keptId, first.value.keptId);
    assert.match(String(second.value.stdout), new RegExp(marker));
    assert.ok(second.value.listed.includes(first.value.keptId));
    assert.equal(second.value.listed.includes(first.value.droppedId), false);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.frida sessions follow browser-like top-level host.ns retention", async () => {
  const fake = runtimeFridaFake();
  setHostFridaForTest(fake.runtime);
  try {
    const first = await runHostEdit(`
const kept = await host.frida.attach("target.exe");
const dropped = await host.frida.attach(4242);
host.ns.instrument = kept;
const once = await kept.eval("return Process.id;");
return { keptId: kept.id, droppedId: dropped.id, pid: kept.pid, once, listed: await host.frida.list() };
`);
    assert.equal(first.value.pid, 4242);
    assert.deepEqual(first.value.once.value, { pid: 4242 });
    assert.deepEqual(first.value.listed, [{ pid: 4242, name: "target.exe" }]);
    assert.equal(fake.attached.length, 2);
    assert.equal(fake.attached[0].isDetached, false);
    assert.equal(fake.attached[1].isDetached, true);

    const second = await runHostEdit(
      `const once = await host.ns.instrument.eval("return Process.id;"); return { id: host.ns.instrument.id, once };`,
      { id: first.id },
    );
    assert.equal(second.value.id, first.value.keptId);
    assert.deepEqual(second.value.once.value, { pid: 4242 });
    assert.equal(fake.attached[0].isDetached, false);

    await runHostEdit("await host.close(); return true;", { id: first.id });
    assert.equal(fake.attached[0].isDetached, true);
  } finally {
    await closeAllHostSessions("test done");
    setHostFridaForTest();
  }
});

test("host.close drops hung consoles on this id", { skip: missingRequirement("pwsh") }, async () => {
  try {
    const first = await runHostEdit(`
const sh = await host.open({ on: "windows-pwsh" });
host.ns.dev = sh;
await sh.run(${JSON.stringify(pwdLine())});
return { extraId: sh.id };
`);
    const closed = await runHostEdit(
      `
await host.close();
return { listed: host.list().map((item) => item.id) };
`,
      { id: first.id },
    );
    assert.equal(closed.value.listed.includes(first.value.extraId), false);

    const after = await runHostEdit(
      `return { hasDev: typeof host.ns.dev !== "undefined", listed: host.list().map((item) => item.id) };`,
      { id: first.id },
    );
    assert.equal(after.value.hasDev, false);
    assert.equal(after.value.listed.includes(first.value.extraId), false);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("invalid flow id is rejected", async () => {
  await assert.rejects(() => runHostEdit("return 1;", { id: "../nope" }), HostEditError);
});

test("spawn profile on selects windows vs WSL; hung profile object works", async () => {
  const wslOn = firstWslOn();
  if (!wslOn) return;
  try {
    const first = await runHostEdit(`
const wslOn = ${JSON.stringify(wslOn)};
const shot = await host.run({ on: wslOn }, "pwd");
host.ns.proj = { on: wslOn };
const sh = await host.open(host.ns.proj);
host.ns.other = sh;
const fromOpen = await sh.run("pwd");
return {
  catalog: host.environments.map((item) => item.on),
  runOn: shot.on,
  runVia: shot.via,
  runStatus: shot.status,
  openOn: sh.on,
  openVia: sh.via,
  openStatus: fromOpen.status,
};
`);
    assert.ok(first.value.catalog.includes("windows-bash"));
    assert.ok(first.value.catalog.includes("windows-pwsh"));
    assert.ok(first.value.catalog.includes(wslOn));
    assert.equal(first.value.runOn, wslOn);
    assert.equal(first.value.runVia, "wsl");
    assert.equal(first.value.openOn, wslOn);
    assert.equal(first.value.openVia, "wsl");
    assert.equal(first.value.runStatus, 0);
    assert.equal(first.value.openStatus, 0);

    const second = await runHostEdit(`return { on: host.ns.other.on, projOn: host.ns.proj.on };`, {
      id: first.id,
    });
    assert.equal(second.value.on, wslOn);
    assert.equal(second.value.projOn, wslOn);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.run and host.open reject missing on and old kind/distro", async () => {
  await assert.rejects(() => runHostEdit(`await host.run("pwd"); return 1;`), /requires \(\{ on \}, line\)/);
  await assert.rejects(() => runHostEdit(`await host.open(); return 1;`), /host.open requires \{ on \}/);
  await assert.rejects(
    () => runHostEdit(`await host.run({ on: "plan9" }, "pwd"); return 1;`),
    HostEditError,
  );
  await assert.rejects(
    () => runHostEdit(`await host.run({ kind: "wsl" }, "pwd"); return 1;`),
    /use on, not kind\/distro/,
  );
  await assert.rejects(
    () => runHostEdit(`await host.ns.console.run("pwd"); return 1;`),
    /host.ns.console.run requires/,
  );
});

test("normalizeSpawnProfile requires on", { skip: missingRequirement("git-bash") }, () => {
  assert.equal(normalizeSpawnProfile({ on: "windows-bash" }).profile, "windows-bash");
  assert.throws(() => normalizeSpawnProfile({}), /on is required/);
  assert.throws(() => normalizeSpawnProfile({ kind: "pwsh" }), /use on, not kind\/distro/);
});

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_1X1_BYTES = [...Buffer.from(PNG_1X1_B64, "base64")];
const WAV_EMPTY_BYTES = [
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
  0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x44, 0xac, 0x00, 0x00, 0x88, 0x58, 0x01, 0x00, 0x02, 0x00, 0x10, 0x00,
  0x64, 0x61, 0x74, 0x61, 0x00, 0x00, 0x00, 0x00,
];

test("host.observe.image registers a stub and sibling image for MCP", async () => {
  try {
    const result = await runHostEdit(`
const png = Uint8Array.from(${JSON.stringify(PNG_1X1_BYTES)});
const image = await host.observe.image(png);
return { image, also: png };
`);
    assert.equal(result.value.image.observe, "image");
    assert.equal(result.value.image.mimeType, "image/png");
    assert.equal(result.value.also.type, "bytes");
    assert.equal(result.observe.length, 1);
    assert.equal(result.observe[0].mimeType, "image/png");
    assert.doesNotMatch(JSON.stringify(result), /iVBORw0KGgo/);

    const mcp = hostEditToMcpResult(result);
    assert.equal(mcp.content[0].type, "text");
    assert.equal(mcp.content[1].type, "image");
    assert.equal(mcp.content[1].data, PNG_1X1_B64);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.observe.image reads a PNG path", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "host-observe-"));
  const file = path.join(dir, "shot.png");
  await fs.writeFile(file, Buffer.from(PNG_1X1_B64, "base64"));
  try {
    const result = await runHostEdit(`return await host.observe.image(${JSON.stringify(file)});`);
    assert.equal(result.value.observe, "image");
    assert.equal(result.value.mimeType, "image/png");
    assert.equal(result.observe[0].bytes, Buffer.from(PNG_1X1_B64, "base64").length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await closeAllHostSessions("test done");
  }
});

test("host.observe.image rejects non-image bytes", async () => {
  await assert.rejects(
    () => runHostEdit(`return await host.observe.image(Uint8Array.from([1, 2, 3, 4]));`),
    /PNG, JPEG, and WebP/,
  );
});

test("host.observe.image emits only the crop and reports its source geometry", async () => {
  const { default: sharp } = await import("sharp");
  const png = await sharp({ create: { width: 10, height: 8, channels: 3, background: "red" } }).png().toBuffer();
  const data = png.toString("base64");
  const file = path.join(mailStoreTestDir, "crop.png");
  fs.writeFileSync(file, png);
  try {
    const result = await runHostEdit(`
await host.observe.image({ data: ${JSON.stringify(data)} }, { crop: [0.2, 0.25, 0.8, 0.75] });
return await host.observe.image(${JSON.stringify(file)}, { crop: [2, 2, 8, 6], unit: "px" });
`);
    assert.equal(result.observe.length, 2);
    assert.deepEqual(result.value.crop, [2, 2, 8, 6]);
    assert.equal(result.value.width, 6);
    assert.equal(result.value.height, 4);
    assert.equal(result.value.sourceWidth, 10);
    assert.equal(result.value.sourceHeight, 8);
    assert.deepEqual(result.observe, [result.value, result.value]);
    const mcp = hostEditToMcpResult(result);
    for (const image of mcp.content.slice(1)) {
      const info = await sharp(Buffer.from(image.data, "base64")).metadata();
      assert.equal(info.width, 6);
      assert.equal(info.height, 4);
    }
    assert.deepEqual(fs.readFileSync(file), png);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.observe.audio registers a stub and sibling audio for MCP", async () => {
  try {
    const result = await runHostEdit(`
const wav = Uint8Array.from(${JSON.stringify(WAV_EMPTY_BYTES)});
const audio = await host.observe.audio(wav);
return { audio, also: wav };
`);
    assert.equal(result.value.audio.observe, "audio");
    assert.equal(result.value.audio.mimeType, "audio/wav");
    assert.equal(result.value.also.type, "bytes");
    assert.equal(result.observe.length, 1);
    assert.equal(result.observe[0].observe, "audio");
    assert.equal(result.observe[0].mimeType, "audio/wav");

    const mcp = hostEditToMcpResult(result);
    assert.equal(mcp.content[0].type, "text");
    assert.equal(mcp.content[1].type, "audio");
    assert.equal(mcp.content[1].mimeType, "audio/wav");
    assert.equal(mcp.content[1].data, Buffer.from(WAV_EMPTY_BYTES).toString("base64"));
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.observe.audio stages ordered batches without leaking a failed prefix", async () => {
  try {
    const result = await runHostEdit(`
const a = Uint8Array.from(${JSON.stringify(WAV_EMPTY_BYTES)});
const b = a.slice();
b[24] = 0x45;
let failed = false;
try { await host.observe.audio([a, new Uint8Array()]); } catch { failed = true; }
return { failed, batch: await host.observe.audio([b, a]) };
`);
    assert.equal(result.value.failed, true);
    assert.deepEqual(result.value.batch.map(s => s.observe), ["audio", "audio"]);
    const media = hostEditToMcpResult(result).content.filter(c => c.type === "audio");
    assert.deepEqual(media.map(c => Buffer.from(c.data, "base64")[24]), [0x45, 0x44]);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.observe.audio reads a WAV path", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "host-observe-audio-"));
  const file = path.join(dir, "render.wav");
  await fs.writeFile(file, Buffer.from(WAV_EMPTY_BYTES));
  try {
    const result = await runHostEdit(`return await host.observe.audio(${JSON.stringify(file)});`);
    assert.equal(result.value.observe, "audio");
    assert.equal(result.value.mimeType, "audio/wav");
    assert.equal(result.observe[0].bytes, WAV_EMPTY_BYTES.length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await closeAllHostSessions("test done");
  }
});

test("host.observe.audio rejects non-audio bytes", async () => {
  await assert.rejects(
    () => runHostEdit(`return await host.observe.audio(Uint8Array.from([1, 2, 3, 4]));`),
    /WAV, MP3, FLAC, and Ogg/,
  );
});

test("host.task exposes persistent pull work with flow-bound claim and completion report", async () => {
  const producer = "task-producer";
  const worker = "task-worker";
  const submitted = await runHostEdit(
    `return await host.task.submit({tag:"impl", requirement:"Implement the requested change"});`,
    { id: producer },
  );
  assert.equal(submitted.value.tag, "impl");
  assert.equal(submitted.value.requirement, "Implement the requested change");

  const before = await runHostEdit(`return await host.task.peek();`, { id: worker });
  assert.equal(before.value.queued.length, 1);
  assert.equal(before.value.queued[0].id, submitted.value.id);
  assert.equal(before.value.queued[0].tag, "impl");
  assert.equal(before.value.queued[0].requirementPreview, "Implement the requested change");
  assert.equal("requirement" in before.value.queued[0], false);

  const filtered = await runHostEdit(`return await host.task.peek({tag:"impl"});`, { id: worker });
  assert.equal(filtered.value.queued.length, 1);

  const emptyFiltered = await runHostEdit(`return await host.task.peek({tag:"other"});`, { id: worker });
  assert.equal(emptyFiltered.value.queued.length, 0);

  const picked = await runHostEdit(
    `return await host.task.pick(${JSON.stringify(submitted.value.id)});`,
    { id: worker },
  );
  assert.equal(picked.value.flowId, worker);
  assert.equal(picked.value.requirement, "Implement the requested change");

  const active = await runHostEdit(`return await host.task.peek();`, { id: producer });
  assert.equal(active.value.active.length, 1);
  assert.equal(active.value.active[0].flowId, worker);
  assert.ok(active.value.active[0].lastApplyAt);

  await runHostEdit(
    `return await host.task.message(${JSON.stringify(submitted.value.id)}, "work is ready");`,
    { id: worker },
  );
  const completed = await runHostEdit(
    `return await host.task.complete(${JSON.stringify(submitted.value.id)}, "Implemented and verified.");`,
    { id: worker },
  );
  assert.equal(completed.value.report, "Implemented and verified.");

  const after = await runHostEdit(`return await host.task.peek();`, { id: producer });
  assert.equal(after.value.completed.length, 1);
  assert.equal(after.value.completed[0].messageCount, 1);
  assert.equal(after.value.completed[0].reportPreview, "Implemented and verified.");
  assert.equal("report" in after.value.completed[0], false);

  const detail = await runHostEdit(
    `return await host.task.get(${JSON.stringify(submitted.value.id)});`,
    { id: producer },
  );
  assert.equal(detail.value.producerFlowId, producer);
  assert.equal(detail.value.report, "Implemented and verified.");
  assert.equal(detail.value.messages[0].from, "worker");

  const audit = await runHostEdit(
    `return await host.task.get(${JSON.stringify(submitted.value.id)});`,
    { id: "task-auditor" },
  );
  assert.equal(audit.value.producerFlowId, producer);
  assert.equal(audit.value.requirement, "Implement the requested change");
  assert.equal(audit.value.report, "Implemented and verified.");
});
