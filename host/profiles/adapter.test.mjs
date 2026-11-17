import assert from "node:assert/strict";
import test from "node:test";
import { adapterProfileDriver, normalizeDynamicProfile } from "./adapter.mjs";

const fileOps = {
  read: async () => "r",
  readBytes: async () => new Uint8Array(),
  write: async () => ({}),
  writeBytes: async () => ({}),
  patch: async () => ({}),
};

test("adapter capabilities follow what the adapter provides", () => {
  const caps = (adapter) => [...normalizeDynamicProfile("p", adapter).capabilities];
  assert.deepEqual(caps({ execute() {} }), ["run", "console"]);
  assert.deepEqual(caps({ oneShot() {} }), ["run"]);
  assert.deepEqual(caps({ console: { spawn() {}, frame() {} } }), ["console"]);
  assert.deepEqual(caps({ fileOps }), ["read", "readBytes", "write", "writeBytes", "patch"]);
  assert.deepEqual(caps({ fileOps: { ...fileOps, replace: async () => ({}) } }), [
    "read", "readBytes", "write", "writeBytes", "replace", "patch",
  ]);
});

test("adapters are validated when registered", () => {
  assert.throws(() => normalizeDynamicProfile("Bad Name", { execute() {} }), /lowercase letters/);
  assert.throws(() => normalizeDynamicProfile("p", {}), /must provide oneShot, execute, console, and\/or fileOps/);
  assert.throws(() => normalizeDynamicProfile("p", { console: { spawn() {} } }), /console\.frame must be a function/);
  assert.throws(() => normalizeDynamicProfile("p", { fileOps: { read() {} } }), /fileOps\.readBytes must be a function/);
  assert.throws(() => normalizeDynamicProfile("p", { fileOps: { ...fileOps, replace: "x" } }), /fileOps\.replace must be a function/);
});

test("binding accepts only per-call fields", () => {
  const driver = adapterProfileDriver(normalizeDynamicProfile("p", { execute() {} }));
  assert.equal(driver.bind({ on: "p", cwd: " /w ", timeoutMs: 5 }).cwd, "/w");
  assert.throws(() => driver.bind({ on: "p", shell: "bash" }), /profile "p" locks shell; change the registered profile instead\./);
});

test("an execute adapter runs lines, bounds output and times out", async () => {
  const seen = [];
  const driver = adapterProfileDriver(normalizeDynamicProfile("p", {
    async execute(command, context) {
      seen.push({ command, cwd: context.cwd, timeoutMs: context.timeoutMs });
      if (command === "hang") return new Promise(() => {});
      return { stdout: "x".repeat(50), value: 7 };
    },
  }));
  const target = driver.bind({ on: "p", cwd: "/w" });
  const ok = await driver.run(target, "go", { maxOutputChars: 10, timeoutMs: 1000 });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout.length, 10);
  assert.equal(ok.stdoutTruncated, true);
  assert.equal(ok.value, 7);
  assert.deepEqual(seen[0], { command: "go", cwd: "/w", timeoutMs: 1000 });
  const hung = await driver.run(target, "hang", { timeoutMs: 30 });
  assert.equal(hung.exitCode, null);
  assert.equal(hung.error.code, "HOST_COMMAND_TIMEOUT");
});

test("a failing prepare step becomes the run's error without executing", async () => {
  let executed = false;
  const driver = adapterProfileDriver(normalizeDynamicProfile("p", { execute() { executed = true; return {}; } }), {
    prepareExecute: async () => { throw new Error("helper broke"); },
  });
  const result = await driver.run(driver.bind({ on: "p" }), "go");
  assert.equal(result.error.message, "helper broke");
  assert.equal(executed, false);
});

test("a oneShot adapter spawns its process spec with stdin", async () => {
  const driver = adapterProfileDriver(normalizeDynamicProfile("p", {
    oneShot(command, context) {
      return {
        exe: process.execPath,
        args: ["-e", "process.stdin.pipe(process.stdout); process.stdin.on('end', () => process.exit(4))"],
        stdin: `${context.cwd}|${command}`,
      };
    },
  }));
  const result = await driver.run(driver.bind({ on: "p", cwd: "/w" }), "hello", { timeoutMs: 20_000 });
  assert.equal(result.stdout, "/w|hello");
  assert.equal(result.exitCode, 4);
});
