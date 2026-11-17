import assert from "node:assert/strict";
import test from "node:test";
import { listHostEnvironments } from "../environments.mjs";
import {
  attachConnectedProfile,
  detachConnectedProfile,
  hostLinkProfileDriver,
  hostLinkProfileNames,
  listConnectedProfiles,
} from "./hostlink.mjs";

const echo = (tag) => ({ async execute(command) { return { stdout: `${tag}:${command}` }; } });

test("attach rejects built-in names and names a flow already registered", () => {
  const builtin = listHostEnvironments()[0]?.on;
  if (builtin) {
    assert.throws(() => attachConnectedProfile(builtin, echo("x"), {}), /is built in and cannot be replaced by HostLink/);
  }
  assert.throws(
    () => attachConnectedProfile("hl-taken", echo("x"), {}, { isFlowProfile: (on) => on === "hl-taken" }),
    /is already registered by a Host flow/,
  );
  assert.equal(hostLinkProfileDriver("hl-taken"), null);
});

test("capabilities come from the adapter plus shell or fileOps metadata", () => {
  try {
    const shell = attachConnectedProfile("hl-shell", { oneShot: () => ["x"] }, { connectionId: "a", shell: "sh" });
    assert.deepEqual(shell.capabilities, ["run", "write", "replace", "patch"]);
    const files = attachConnectedProfile("hl-files", echo("f"), { connectionId: "b", fileOps: {} });
    assert.deepEqual(files.capabilities, ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"]);
    const bare = attachConnectedProfile("hl-bare", echo("b"), { connectionId: "c", files: false, shell: "sh" });
    assert.deepEqual(bare.capabilities, ["run", "console"]);
    assert.deepEqual(hostLinkProfileNames().filter((on) => on.startsWith("hl-")), ["hl-shell", "hl-files", "hl-bare"]);
    assert.deepEqual(listConnectedProfiles().find((row) => row.on === "hl-shell"), {
      on: "hl-shell",
      dynamic: false,
      connected: true,
      description: "",
      capabilities: ["run", "write", "replace", "patch"],
      shell: "sh",
      language: "",
      kind: "execution",
    });
    assert.equal(hostLinkProfileDriver("hl-bare").files({ execute() {} }), null);
    assert.ok(hostLinkProfileDriver("hl-shell").files({ execute() {} }));
  } finally {
    for (const [on, id] of [["hl-shell", "a"], ["hl-files", "b"], ["hl-bare", "c"]]) detachConnectedProfile(on, id);
  }
});

test("detach only removes the connection that owns the name", () => {
  attachConnectedProfile("hl-owned", echo("new"), { connectionId: "new" });
  assert.deepEqual(detachConnectedProfile("hl-owned", "old"), { on: "hl-owned", removed: false });
  assert.ok(hostLinkProfileDriver("hl-owned"));
  assert.deepEqual(detachConnectedProfile("hl-owned", "new"), { on: "hl-owned", removed: true });
  assert.equal(hostLinkProfileDriver("hl-owned"), null);
});

test("a console follows the connection that currently owns the name", async () => {
  attachConnectedProfile("hl-swap", echo("old"), { connectionId: "old", kind: "interactive" });
  const driver = hostLinkProfileDriver("hl-swap");
  const session = driver.open("hl-swap-console", driver.bind({ on: "hl-swap" }));
  assert.equal((await session.run("a")).stdout, "old:a");
  attachConnectedProfile("hl-swap", echo("new"), { connectionId: "new", kind: "interactive" });
  assert.equal((await session.run("b")).stdout, "new:b");
  detachConnectedProfile("hl-swap", "new");
  await assert.rejects(session.run("c"), /connected profile "hl-swap" is currently offline\./);
});
