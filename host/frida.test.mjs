import assert from "node:assert/strict";
import test from "node:test";
import {
  attachHostFrida,
  closeAllHostFridaSessions,
  hostFridaSessionCount,
  isHostFridaHandle,
  listHostFridaProcesses,
  setHostFridaForTest,
  encodeFridaEvalValue,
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

test("Frida eval results carry bytes as hex instead of losing them in JSON", () => {
  const bytes = new Uint8Array([0x0f, 0x8b, 0x00, 0xff]);
  const pointer = { toJSON: () => "0x1000" };
  const encoded = encodeFridaEvalValue({ raw: bytes.buffer, view: bytes.subarray(1, 3), nested: [{ at: pointer, n: 1 }], text: "x", none: null }, 16);
  assert.deepEqual(JSON.parse(JSON.stringify(encoded)), {
    raw: { bytes: 4, hex: "0f8b00ff" }, view: { bytes: 2, hex: "8b00" }, nested: [{ at: "0x1000", n: 1 }], text: "x", none: null,
  });
  assert.equal(encodeFridaEvalValue(7, 16), 7);
  assert.equal(encodeFridaEvalValue(undefined, 16), undefined);
  assert.throws(() => encodeFridaEvalValue(new ArrayBuffer(17), 16), /holds 17 bytes; the inline limit is 16/);
  const loop = {}; loop.self = loop;
  assert.throws(() => encodeFridaEvalValue(loop, 16), /cyclic/);
  // The encoder is embedded by source text, so it may not close over module state.
  const standalone = new Function(`return (${encodeFridaEvalValue.toString()})`)();
  assert.deepEqual(standalone(new Uint8Array([1, 2]).buffer, 16), { bytes: 2, hex: "0102" });
});

test("an explicit control endpoint attaches through that device and never injects locally", async () => {
  const fake = fakeFrida();
  const calls = [];
  setHostFridaForTest({
    getLocalDevice: () => assert.fail("must never fall back to local injection"),
    getDeviceManager: () => ({
      async addRemoteDevice(address, options) {
        calls.push([address, options]);
        if (address === "127.0.0.1:1") throw new Error("connection refused");
        return fake.runtime.getLocalDevice();
      },
    }),
  });
  try {
    assert.deepEqual(await listHostFridaProcesses({ address: " 127.0.0.1:31941 " }), [{ pid: 10, name: "alpha.exe" }, { pid: 20, name: "beta.exe" }]);
    const handle = await attachHostFrida("alpha.exe", { address: "127.0.0.1:31941", token: "t" });
    assert.equal(handle.address, "127.0.0.1:31941");
    assert.equal(handle.pid, 10);
    assert.deepEqual((await handle.eval("return 1;")).value, { answer: 42 });
    assert.deepEqual(calls, [["127.0.0.1:31941", {}], ["127.0.0.1:31941", { token: "t" }]]);
    await handle.close();
    assert.equal(fake.attached[0].isDetached, true);
    await assert.rejects(() => attachHostFrida(10, { address: "127.0.0.1:1" }), /control endpoint 127\.0\.0\.1:1 is not reachable: connection refused/);
    for (const bad of [{ address: "" }, { address: 27042 }, { address: "127.0.0.1" }, { address: "127.0.0.1:99999" }, { address: null }, { token: "t" }, "127.0.0.1:1"]) {
      await assert.rejects(() => attachHostFrida(10, bad), /host\.frida/);
    }
  } finally {
    await closeAllHostFridaSessions();
    setHostFridaForTest();
  }
});

test("Host modules do not import the frida package at startup", async () => {
  const fs = await import("node:fs");
  for (const file of ["./frida.mjs", "./runtime.mjs", "./mcp.mjs"]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /^import[^;]*from\s+["']frida["']/m, file);
  }
});
