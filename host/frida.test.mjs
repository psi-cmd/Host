import assert from "node:assert/strict";
import test from "node:test";
import {
  attachHostFrida,
  closeAllHostFridaSessions,
  hostFridaSessionCount,
  isHostFridaHandle,
  listHostFridaProcesses,
  setHostFridaForTest,
} from "./frida.mjs";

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

class FakeScript {
  constructor(source) {
    this.source = source;
    this.message = new Signal();
    this.destroyed = new Signal();
    this.isDestroyed = false;
    this.exports = { echo: async (value) => value };
  }
  async load() {
    const token = /__hostFridaEval:\s*"([^"]+)"/.exec(this.source)?.[1];
    if (token) {
      queueMicrotask(() => {
        this.message.emit({ type: "send", payload: { side: "trace" } }, null);
        this.message.emit({ type: "send", payload: { __hostFridaEval: token, ok: true, value: { answer: 42 } } }, null);
      });
    }
  }
  post(message) {
    this.message.emit({ type: "send", payload: { posted: message.payload } }, null);
  }
  async unload() {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    this.destroyed.emit();
  }
}

class FakeSession {
  constructor(pid) {
    this.pid = pid;
    this.detached = new Signal();
    this.isDetached = false;
    this.scripts = [];
  }
  async createScript(source) {
    const script = new FakeScript(source);
    this.scripts.push(script);
    return script;
  }
  async detach() {
    if (this.isDetached) return;
    this.isDetached = true;
    this.detached.emit("application-requested");
  }
}

function fakeFrida() {
  const attached = [];
  const device = {
    async enumerateProcesses() {
      return [
        { pid: 20, name: "beta.exe" },
        { pid: 10, name: "alpha.exe" },
      ];
    },
    async attach(pid) {
      const session = new FakeSession(pid);
      attached.push(session);
      return session;
    },
  };
  return {
    attached,
    runtime: {
      async getLocalDevice() {
        return device;
      },
    },
  };
}

test("Frida process listing is local, compact, and pid-sorted", async () => {
  const fake = fakeFrida();
  setHostFridaForTest(fake.runtime);
  try {
    assert.deepEqual(await listHostFridaProcesses(), [
      { pid: 10, name: "alpha.exe" },
      { pid: 20, name: "beta.exe" },
    ]);
  } finally {
    await closeAllHostFridaSessions();
    setHostFridaForTest();
  }
});

test("Frida attach exposes one-shot eval and persistent script messages", async () => {
  const fake = fakeFrida();
  setHostFridaForTest(fake.runtime);
  try {
    const handle = await attachHostFrida("alpha.exe");
    assert.equal(handle.pid, 10);
    assert.equal(handle.processName, "alpha.exe");
    assert.equal(isHostFridaHandle(handle), true);
    assert.equal(hostFridaSessionCount(), 1);

    const once = await handle.eval("return { ignoredByFake: true };");
    assert.deepEqual(once.value, { answer: 42 });
    assert.deepEqual(once.messages, [{ message: { type: "send", payload: { side: "trace" } } }]);

    const script = await handle.script("recv('ping', function () {});");
    assert.equal(isHostFridaHandle(script), true);
    assert.equal(await script.exports.echo("ok"), "ok");
    script.post({ type: "ping", payload: 7 });
    assert.deepEqual(script.read(), {
      messages: [{ message: { type: "send", payload: { posted: 7 } } }],
      truncated: false,
    });
    assert.deepEqual(script.read(), { messages: [], truncated: false });

    await handle.close();
    assert.equal(handle.closed, true);
    assert.equal(script.closed, true);
    assert.equal(hostFridaSessionCount(), 0);
  } finally {
    await closeAllHostFridaSessions();
    setHostFridaForTest();
  }
});

test("Frida exact-name attach refuses ambiguity instead of guessing", async () => {
  const runtime = {
    async getLocalDevice() {
      return {
        async enumerateProcesses() {
          return [
            { pid: 1, name: "same.exe" },
            { pid: 2, name: "same.exe" },
          ];
        },
        async attach() {
          throw new Error("should not attach");
        },
      };
    },
  };
  setHostFridaForTest(runtime);
  try {
    await assert.rejects(() => attachHostFrida("same.exe"), /matched multiple pids \(1, 2\)/);
  } finally {
    await closeAllHostFridaSessions();
    setHostFridaForTest();
  }
});
