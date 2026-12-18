import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listHostEnvironments, listUnavailableHostEnvironments } from "./environments.mjs";
import { attachConnectedProfile, closeAllHostSessions, detachConnectedProfile, runHostEdit } from "./runtime.mjs";

// These tests pin the observable profile surface (listing rows, resolution
// errors, capability routing) so the driver refactor cannot drift from it.

let dir = "";
const saved = {};

test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-profiles-"));
  for (const key of ["HOST_MAIL_STORE_FILE", "HOST_APPLY_LOG_FILE", "HOST_TASK_STORE_FILE"]) saved[key] = process.env[key];
  process.env.HOST_MAIL_STORE_FILE = path.join(dir, "mail.jsonl");
  process.env.HOST_APPLY_LOG_FILE = path.join(dir, "apply.jsonl");
  process.env.HOST_TASK_STORE_FILE = path.join(dir, "tasks.jsonl");
});

test.afterEach(async () => {
  await closeAllHostSessions("test done");
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function echoExecute(tag) {
  return async (command, context) => ({ status: 0, stdout: `${tag}:${command}:${context.cwd}` });
}

function connect(on, adapter, metadata) {
  const connectionId = `${on}-conn`;
  attachConnectedProfile(on, adapter, { connectionId, ...metadata });
  return () => detachConnectedProfile(on, connectionId);
}

const flowRegistration = `
host.profiles.register("tp-flow", {
  description: "flow adapter",
  execute: async (command, context) => ({ status: 0, stdout: "flow:" + command + ":" + context.cwd }),
  fileOps: {
    read: async (p) => ({ path: p, text: "flow-read" }),
    readBytes: async () => Uint8Array.of(1, 2, 3),
    write: async (p) => ({ path: p, written: true }),
    writeBytes: async (p) => ({ path: p, writtenBytes: true }),
    patch: async () => ({ patched: true }),
  },
});
host.profiles.register("tp-console-only", {
  console: { spawn: () => [process.execPath, "-e", ""], frame: (command) => command },
});
`;

test("profile listing rows keep their exact shape and order", async () => {
  const cleanups = [
    connect("tp-conn-js", { execute: echoExecute("js") }, { kind: "interactive", language: "javascript", description: "js realm" }),
    connect("tp-conn-sh", { oneShot: () => [process.execPath, "-e", ""] }, { shell: "sh" }),
  ];
  try {
    const result = await runHostEdit(`${flowRegistration}
const names = ["tp-conn-js", "tp-conn-sh", "tp-flow", "tp-console-only"];
return {
  list: host.profiles.list().filter((row) => names.includes(row.on) || !row.dynamic && !row.connected),
  environments: host.environments.filter((row) => names.includes(row.on) || !row.dynamic && !row.connected),
  get: Object.fromEntries([...names, "windows-pwsh", "tp-missing"].map((name) => [name, host.profiles.get(name)])),
};`);
    const builtins = [
      ...listHostEnvironments().map((item) => ({
        ...item,
        dynamic: false,
        capabilities: item.on === "windows-pwsh-admin" ? ["console"] : ["run", "console", "files", "workspace"],
      })),
      // Built-ins this machine cannot provide follow the available ones.
      ...listUnavailableHostEnvironments().map((item) => ({ ...item, dynamic: false, capabilities: [] })),
    ];
    const expected = [
      ...builtins,
      {
        on: "tp-conn-js",
        dynamic: false,
        connected: true,
        description: "js realm",
        capabilities: ["run", "console"],
        shell: "",
        language: "javascript",
        kind: "interactive",
      },
      {
        on: "tp-conn-sh",
        dynamic: false,
        connected: true,
        description: "",
        capabilities: ["run", "write", "replace", "patch"],
        shell: "sh",
        language: "",
        kind: "execution",
      },
      {
        on: "tp-flow",
        dynamic: true,
        description: "flow adapter",
        capabilities: ["run", "console", "read", "readBytes", "write", "writeBytes", "patch"],
      },
      { on: "tp-console-only", dynamic: true, description: "", capabilities: ["console"] },
    ];
    // JSON text also pins key order, which agents see.
    assert.equal(JSON.stringify(result.value.list), JSON.stringify(expected));
    assert.equal(JSON.stringify(result.value.environments), JSON.stringify(expected));
    for (const row of expected.slice(builtins.length)) {
      assert.equal(JSON.stringify(result.value.get[row.on]), JSON.stringify(row), row.on);
    }
    const pwsh = builtins.find((row) => row.on === "windows-pwsh") ?? null;
    assert.equal(JSON.stringify(result.value.get["windows-pwsh"]), JSON.stringify(pwsh));
    assert.equal(result.value.get["tp-missing"], null);
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
});

test("profile resolution and registration errors keep their messages", async () => {
  const cleanup = connect("tp-conn-js", { execute: echoExecute("js") }, { kind: "interactive", language: "javascript" });
  try {
    const unknown = await runHostEdit(`return await host.run({ on: "tp-missing" }, "x");`).catch((error) => error);
    assert.match(unknown.message, /on "tp-missing" is not an environment\./);
    assert.match(unknown.message, /Connected HostLink and flow-local profiles right now: [^;]*tp-conn-js/);

    const first = await runHostEdit(`${flowRegistration} return true;`);
    const locked = await runHostEdit(`return await host.run({ on: "tp-flow", shell: "bash" }, "x");`, { id: first.id }).catch((e) => e);
    assert.equal(locked.message, 'profile "tp-flow" locks shell; change the registered profile instead.');

    const builtinName = await runHostEdit(`host.profiles.register("windows-pwsh", { execute() {} });`, { id: first.id }).catch((e) => e);
    if (listHostEnvironments().some((row) => row.on === "windows-pwsh")) {
      assert.equal(builtinName.message, 'profile "windows-pwsh" is built in and cannot be replaced');
    }
    const shadow = await runHostEdit(`host.profiles.register("tp-conn-js", { execute() {} });`, { id: first.id }).catch((e) => e);
    assert.equal(shadow.message, 'profile "tp-conn-js" is connected through HostLink and cannot be shadowed by a flow-local profile');
    assert.throws(
      () => attachConnectedProfile("tp-flow", { execute() {} }, { connectionId: "x" }),
      /profile "tp-flow" is already registered by a Host flow/,
    );

    const noFiles = await runHostEdit(`return await host.read({ on: "tp-conn-js" }, "/x.txt");`, { id: first.id }).catch((e) => e);
    assert.equal(noFiles.message, 'profile "tp-conn-js" does not provide files');

    const noRun = await runHostEdit(`return await host.run({ on: "tp-console-only" }, "x");`, { id: first.id });
    assert.equal(noRun.value.status, null);
    assert.equal(noRun.value.error.message, 'profile "tp-console-only" does not provide run');
    assert.equal(noRun.value.error.code, "PROFILE_CAPABILITY_MISSING");
  } finally {
    cleanup();
  }
});

test("a console on a run-only connected profile fails to open", async () => {
  const cleanup = connect("tp-conn-sh", { oneShot: () => [process.execPath, "-e", ""] }, { shell: "sh" });
  try {
    const failed = await runHostEdit(`return await host.open({ on: "tp-conn-sh" });`).catch((e) => e);
    assert.equal(failed.message, 'profile "tp-conn-sh" does not provide console');
    assert.equal(failed.code, "PROFILE_CAPABILITY_MISSING");
  } finally {
    cleanup();
  }
});

test("execute profiles serve run and console without a workspace cwd and route declared file ops", async () => {
  const first = await runHostEdit(`${flowRegistration}
const run = await host.run({ on: "tp-flow", cwd: "/w" }, "abc");
const c = await host.open({ on: "tp-flow" });
const one = await c.run("x");
const two = await c.run("y", { maxOutputChars: 1000 });
return {
  run: { stdout: run.stdout, status: run.status, on: run.on, profile: run.profile, error: run.error },
  console: { on: c.on, one: one.stdout, two: two.stdout, output: c.output, last: c.lastResult.stdout },
  read: await host.read({ on: "tp-flow" }, "/r.txt"),
  bytes: Array.from(await host.readBytes({ on: "tp-flow" }, "/r.bin")),
  write: await host.write({ on: "tp-flow" }, "/w.txt", "t"),
  writeBytes: await host.writeBytes({ on: "tp-flow" }, "/w.bin", Uint8Array.of(9)),
  patch: await host.patch({ on: "tp-flow" }, "*** Begin Patch\\n*** End Patch"),
};`);
  assert.deepEqual(first.value.run, { stdout: "flow:abc:/w", status: 0, on: "tp-flow", profile: "tp-flow", error: null });
  assert.deepEqual(first.value.console, {
    on: "tp-flow",
    one: "flow:x:",
    two: "flow:y:",
    output: "flow:x:flow:y:",
    last: "flow:y:",
  });
  assert.deepEqual(first.value.read, { path: "/r.txt", text: "flow-read" });
  assert.deepEqual(first.value.bytes, [1, 2, 3]);
  assert.deepEqual(first.value.write, { path: "/w.txt", written: true });
  assert.deepEqual(first.value.writeBytes, { path: "/w.bin", writtenBytes: true });
  assert.deepEqual(first.value.patch, { patched: true });
});

test("host.replace routes to an adapter's optional fileOps.replace", async () => {
  const result = await runHostEdit(`
const fileOps = {
  read: async () => ({}),
  readBytes: async () => Uint8Array.of(),
  write: async () => ({}),
  writeBytes: async () => ({}),
  patch: async () => ({}),
};
host.profiles.register("tp-replace", {
  execute: async () => ({ status: 0, stdout: "" }),
  fileOps: { ...fileOps, replace: async (p, oldText, newText, opts) => ({ path: p, oldText, newText, opts }) },
});
host.profiles.register("tp-no-replace", { execute: async () => ({ status: 0, stdout: "" }), fileOps });
const missing = await host.replace({ on: "tp-no-replace" }, "/x.txt", "a", "b").catch((e) => e.message);
return {
  caps: host.profiles.get("tp-replace").capabilities,
  replaced: await host.replace({ on: "tp-replace" }, "/r.txt", "old", "new", { replaceAll: true }),
  missing,
};`);
  assert.deepEqual(result.value.caps, ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"]);
  assert.deepEqual(result.value.replaced, { path: "/r.txt", oldText: "old", newText: "new", opts: { replaceAll: true } });
  assert.equal(result.value.missing, 'profile "tp-no-replace" does not provide files');
});

test("a connected execute console follows a replaced connection and reports it offline", async () => {
  const on = "tp-conn-swap";
  attachConnectedProfile(on, { execute: echoExecute("old") }, { connectionId: "c-old", kind: "interactive" });
  const first = await runHostEdit(`host.ns.c = await host.open({ on: "${on}" }); return (await host.ns.c.run("a")).stdout;`);
  assert.equal(first.value, "old:a:");
  attachConnectedProfile(on, { execute: echoExecute("new") }, { connectionId: "c-new", kind: "interactive" });
  const second = await runHostEdit(`return (await host.ns.c.run("b")).stdout;`, { id: first.id });
  assert.equal(second.value, "new:b:");
  detachConnectedProfile(on, "c-new");
  const third = await runHostEdit(`return (await host.ns.c.run("c")).error;`, { id: first.id }).catch((e) => e);
  assert.match(third.message, /connected profile "tp-conn-swap" is currently offline\./);
});

test("windows-pwsh-admin offers no Host file access, so nothing is written unelevated", async () => {
  const target = path.join(dir, "admin-probe.txt").replace(/\\/g, "/");
  fs.writeFileSync(path.join(dir, "admin-read.txt"), "x");
  const readable = path.join(dir, "admin-read.txt").replace(/\\/g, "/");
  const calls = {
    read: `await host.read({ on: "windows-pwsh-admin" }, ${JSON.stringify(readable)})`,
    readBytes: `await host.readBytes({ on: "windows-pwsh-admin" }, ${JSON.stringify(readable)})`,
    write: `await host.write({ on: "windows-pwsh-admin" }, ${JSON.stringify(target)}, "x")`,
    writeBytes: `await host.writeBytes({ on: "windows-pwsh-admin" }, ${JSON.stringify(target)}, Uint8Array.of(1))`,
    patch: `await host.patch({ on: "windows-pwsh-admin" }, "*** Begin Patch\\n*** Add File: ${target}\\n+x\\n*** End Patch")`,
    workspace: `host.workspace.set({ on: "windows-pwsh-admin", cwd: ${JSON.stringify(dir.replace(/\\/g, "/"))} })`,
  };
  for (const [name, call] of Object.entries(calls)) {
    const failed = await runHostEdit(`return ${call};`).catch((error) => error);
    assert.ok(failed instanceof Error, `${name} should fail`);
    assert.match(failed.message, /profile "windows-pwsh-admin" does not provide files/, name);
  }
  const bang = await runHostEdit(`! windows-pwsh-admin write ${target}\nx\n! <EOF>\nreturn true;`).catch((error) => error);
  assert.match(bang.message, /profile "windows-pwsh-admin" does not provide files/);
  assert.equal(fs.existsSync(target), false);
});
