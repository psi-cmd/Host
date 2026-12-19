import assert from "node:assert/strict";
import test from "node:test";
import { listHostEnvironments } from "../environments.mjs";
import { localProfileDriver, localProfileInfo } from "./local.mjs";

const available = new Set(listHostEnvironments().map((item) => item.on));

const nativeBash = listHostEnvironments().find(item => item.platform === "linux" || item.platform === "macos")?.on;
test("native Bash runs scripts and keeps console state in the selected cwd", { skip: !nativeBash }, async () => {
  const driver = localProfileDriver(nativeBash);
  const target = driver.bind({ on: nativeBash, cwd: "/tmp" });
  const run = await driver.run(target, 'printf "%s:%s" "$PWD" "$AGENT_HARNESS"; exit 3');
  assert.equal(run.stdout, "/tmp:host");
  assert.equal(run.exitCode, 3);
  const session = driver.open("native-bash-test", target);
  try {
    await session.ready;
    await session.run("x=41");
    const result = await session.run('printf "%s:%s" "$PWD" "$((x+1))"');
    assert.equal(result.stdout.trim(), "/tmp:42");
  } finally {
    await session.close();
  }
});

test("local listing rows add dynamic:false and the public capabilities", () => {
  assert.deepEqual(localProfileInfo({ on: "windows-pwsh", via: "native", shell: "pwsh" }), {
    on: "windows-pwsh",
    via: "native",
    shell: "pwsh",
    dynamic: false,
    capabilities: ["run", "console", "files", "workspace"],
  });
  assert.deepEqual(localProfileInfo({ on: "windows-pwsh-admin", via: "native", shell: "pwsh" }).capabilities, ["console"]);
});

test("the admin driver is console-only, raw-bang-only and flow-scoped", () => {
  const admin = localProfileDriver("windows-pwsh-admin");
  assert.equal(admin.rawBangOnly, true);
  assert.equal(admin.consoleScope, "flow");
  assert.deepEqual([...admin.capabilities].sort(), ["console", "workspace"]);
  const shell = localProfileDriver("windows-bash");
  assert.equal(shell.rawBangOnly, false);
  assert.equal(shell.consoleScope, "call");
  assert.deepEqual([...shell.capabilities].sort(), ["console", "files", "run", "workspace"]);
});

test("binding validates the name and locked fields through the environment catalog", () => {
  assert.throws(() => localProfileDriver("nope").bind({ on: "nope" }), /is not an environment/);
  assert.throws(() => localProfileDriver("windows").bind({ on: "windows" }), /ambiguous/);
  if (available.has("windows-pwsh")) {
    assert.throws(() => localProfileDriver("windows-pwsh").bind({ on: "windows-pwsh", shell: "bash" }), /locks shell/);
    const target = localProfileDriver("windows-pwsh").bind({ on: "windows-pwsh", cwd: " C:\\ " });
    assert.equal(target.cwd, "C:\\");
    assert.equal(target.runtime, "windows-pwsh");
  }
});

test("a local driver runs one-shot commands and opens consoles", { skip: !available.has("windows-pwsh") }, async () => {
  const driver = localProfileDriver("windows-pwsh");
  const target = driver.bind({ on: "windows-pwsh" });
  const run = await driver.run(target, "Write-Output ('a' + 'b'); exit 3", { timeoutMs: 20_000 });
  assert.equal(run.stdout.trim(), "ab");
  assert.equal(run.exitCode, 3);
  const session = driver.open("local-test-console", target);
  try {
    await session.ready;
    const first = await session.run("$x = 41", { timeoutMs: 20_000 });
    assert.equal(first.exitCode, 0);
    const second = await session.run("$x + 1", { timeoutMs: 20_000 });
    assert.equal(second.stdout.trim(), "42");
  } finally {
    await session.close();
  }
});
