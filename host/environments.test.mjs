import assert from "node:assert/strict";
import test from "node:test";
import {
  listHostEnvironments,
  requireProfileLine,
  resolveHostEnvironment,
  wslEnvironmentOn,
} from "./environments.mjs";
import { normalizeSpawnProfile } from "./runtime.mjs";

test("wslEnvironmentOn slugs the real distro name", () => {
  assert.equal(wslEnvironmentOn("Ubuntu"), "wsl-ubuntu");
  assert.equal(wslEnvironmentOn("debian"), "wsl-debian");
  assert.equal(wslEnvironmentOn("docker-desktop"), "wsl-docker-desktop");
});

test("resolveHostEnvironment maps windows to native pwsh", () => {
  const env = resolveHostEnvironment({ on: "windows" });
  assert.equal(env.on, "windows");
  assert.equal(env.via, "native");
  assert.equal(env.kind, "windows");
  assert.equal(env.shell, "pwsh");
  assert.ok(env.exe);
});

test("resolveHostEnvironment rejects kind/distro, empty on, and bare ubuntu", () => {
  assert.throws(() => resolveHostEnvironment({}), /on is required/);
  assert.throws(() => resolveHostEnvironment({ kind: "wsl" }), /use on, not kind\/distro/);
  assert.throws(() => resolveHostEnvironment({ on: "wsl", distro: "Ubuntu" }), /use on, not kind\/distro/);
  assert.throws(() => resolveHostEnvironment({ on: "wsl" }), /mechanism, not an environment/);
  assert.throws(() => resolveHostEnvironment({ on: "ubuntu" }), /wsl-<distro>/);
  assert.throws(() => resolveHostEnvironment({ on: "ssh-lab" }), /not configured/);
});

test("requireProfileLine requires ({ on }, line)", () => {
  assert.throws(() => requireProfileLine("pwd", undefined, "host.run"), /requires \(\{ on \}, line\)/);
  assert.throws(() => requireProfileLine({ on: "windows" }, "", "host.run"), /non-empty command line/);
  const parsed = requireProfileLine({ on: "windows", timeoutMs: 8_000 }, "Get-Location", "host.run");
  assert.equal(parsed.line, "Get-Location");
  assert.equal(parsed.profile.timeoutMs, 8_000);
});

test("normalizeSpawnProfile requires on and lists the catalog on unknown", () => {
  assert.throws(() => normalizeSpawnProfile({}), /on is required/);
  const win = normalizeSpawnProfile({ on: "windows" });
  assert.equal(win.kind, "windows");
  assert.equal(win.via, "native");
  assert.throws(() => normalizeSpawnProfile({ on: "plan9" }), /Available:/);
});

test("WSL catalog maps wsl-<slug> to a listed distro", () => {
  const guest = listHostEnvironments().find((item) => item.via === "wsl");
  if (!guest) return;
  const env = resolveHostEnvironment({ on: guest.on });
  assert.equal(env.via, "wsl");
  assert.equal(env.kind, "wsl");
  assert.equal(env.on, guest.on);
  assert.equal(env.distro, guest.distro);
  assert.equal(env.shell, "bash");
});
