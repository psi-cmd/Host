import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertFlowProfileNameFree, listProfileInfos, profileInfo, resolveProfile } from "./profiles/registry.mjs";
import {
  linuxBashIdentity,
  listHostEnvironments,
  listUnavailableHostEnvironments,
  requireProfileLine,
  resolveHostEnvironment,
  wslEnvironmentOn,
} from "./environments.mjs";
import { normalizeSpawnProfile, runHostEdit } from "./runtime.mjs";
import { missingRequirement } from "./testing/requirements.mjs";

test("wslEnvironmentOn slugs the real distro name", () => {
  assert.equal(wslEnvironmentOn("Ubuntu"), "wsl-ubuntu");
  assert.equal(wslEnvironmentOn("debian"), "wsl-debian");
  assert.equal(wslEnvironmentOn("docker-desktop"), "wsl-docker-desktop");
});

test("resolveHostEnvironment maps locked Windows profiles", { skip: missingRequirement("git-bash", "pwsh") }, (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows profiles are available only on Windows");
    return;
  }
  const bash = resolveHostEnvironment({ on: "windows-bash" });
  assert.equal(bash.on, "windows-bash");
  assert.equal(bash.profile, "windows-bash");
  assert.equal(bash.via, "native");
  assert.equal(bash.platform, "windows");
  assert.equal(bash.shell, "bash");
  assert.ok(bash.exe.toLowerCase().endsWith("bash.exe"));

  const pwsh = resolveHostEnvironment({ on: "windows-pwsh" });
  assert.equal(pwsh.on, "windows-pwsh");
  assert.equal(pwsh.profile, "windows-pwsh");
  assert.equal(pwsh.via, "native");
  assert.equal(pwsh.platform, "windows");
  assert.equal(pwsh.shell, "pwsh");
  assert.ok(pwsh.exe);

  const admin = resolveHostEnvironment({ on: "windows-pwsh-admin" });
  assert.equal(admin.on, "windows-pwsh-admin");
  assert.equal(admin.runtime, "windows-pwsh-admin");
  assert.equal(admin.via, "native");
  assert.equal(admin.platform, "windows");
  assert.equal(admin.shell, "pwsh");
  assert.ok(admin.exe);

  assert.throws(() => resolveHostEnvironment({ on: "windows" }), /windows-bash|windows-pwsh/);
  assert.throws(() => resolveHostEnvironment({ on: "windows-bash", shell: "pwsh" }), /locks shell/);
  assert.throws(() => resolveHostEnvironment({ on: "windows-bash", via: "wsl" }), /locks via/);
  assert.throws(() => resolveHostEnvironment({ on: "windows-bash", profile: "windows-pwsh" }), /locks profile/);
});

test("resolveHostEnvironment rejects kind/distro, empty on, and bare ubuntu", () => {
  assert.throws(() => resolveHostEnvironment({}), /on is required/);
  assert.throws(() => resolveHostEnvironment({ kind: "wsl" }), /use on, not kind\/distro/);
  assert.throws(() => resolveHostEnvironment({ on: "wsl", distro: "Ubuntu" }), /use on, not kind\/distro/);
  assert.throws(() => resolveHostEnvironment({ on: "wsl" }), /mechanism, not an environment/);
  assert.throws(() => resolveHostEnvironment({ on: "ubuntu" }), /wsl-<distro>/);
  assert.throws(() => resolveHostEnvironment({ on: "ssh-lab" }), /not an environment/);
});

test("requireProfileLine requires ({ on }, line)", () => {
  assert.throws(() => requireProfileLine("pwd", undefined, "host.run"), /requires \(\{ on \}, line\)/);
  assert.throws(() => requireProfileLine({ on: "windows-bash" }, "", "host.run"), /non-empty command line/);
  const parsed = requireProfileLine({ on: "windows-bash", timeoutMs: 8_000 }, "pwd", "host.run");
  assert.equal(parsed.line, "pwd");
  assert.equal(parsed.profile.timeoutMs, 8_000);
});

test("normalizeSpawnProfile requires on and lists the catalog on unknown", { skip: missingRequirement("git-bash") }, () => {
  assert.throws(() => normalizeSpawnProfile({}), /on is required/);
  if (process.platform !== "win32") return;
  const win = normalizeSpawnProfile({ on: "windows-bash" });
  assert.equal(win.profile, "windows-bash");
  assert.equal(win.platform, "windows");
  assert.equal(win.via, "native");
  assert.throws(() => normalizeSpawnProfile({ on: "plan9" }), /Available:/);
});

test("WSL catalog maps wsl-<slug> to a listed distro", () => {
  const guest = listHostEnvironments().find((item) => item.via === "wsl");
  if (!guest) return;
  const env = resolveHostEnvironment({ on: guest.on });
  assert.equal(env.via, "wsl");
  assert.equal(env.profile, guest.on);
  assert.equal(env.platform, "wsl");
  assert.equal(env.on, guest.on);
  assert.equal(env.distro, guest.distro);
  assert.equal(env.shell, "bash");
});

test("requireProfileLine accepts the swapped (line, { on }) order and explains bad calls", () => {
  assert.deepEqual(requireProfileLine("ls", { on: "windows-bash" }, "host.run"), { profile: { on: "windows-bash" }, line: "ls" });
  const example = process.platform === "linux" ? profileInfo("linux-bash").on
    : process.platform === "darwin" ? "macos-bash" : "windows-bash";
  assert.throws(() => requireProfileLine("ls", undefined, "host.run"), error => {
    assert.match(error.message, /got a string then nothing/);
    assert.ok(error.message.includes('host.run({ on: "' + example + '" }, "git status")'));
    return true;
  });
  assert.throws(() => requireProfileLine({ on: "windows-bash" }, "  ", "host.run"), /got an empty string.*raw bang cell/);
});

test("an unknown profile names the live HostLink/flow-local profiles", () => {
  assert.throws(() => normalizeSpawnProfile({ on: "my-mac" }), /Connected HostLink and flow-local profiles right now: .*host\.profiles\.list\(\)/);
});

test("Linux Bash uses release ID independently of version and base distribution", () => {
  assert.deepEqual(linuxBashIdentity('ID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"'), {
    on: "ubuntu-bash", platform: "linux", distro: "ubuntu", version: "24.04",
  });
  assert.deepEqual(linuxBashIdentity("ID='arch'"), { on: "arch-bash", platform: "linux", distro: "arch" });
  assert.equal(linuxBashIdentity("ID=example_os.2").on, "example-os-2-bash");
  for (const release of ["", "ID_LIKE=ubuntu", "ID=../test", "ID=windows", "ID=wsl-test"]) {
    assert.equal(linuxBashIdentity(release).on, "linux-bash");
  }
});

test("one native profile is listed and the Linux alias resolves to it", { skip: process.platform !== "linux" }, () => {
  const rows = listProfileInfos().filter(item => item.platform === "linux" && item.via === "native");
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.arch, process.arch);
  assert.deepEqual(profileInfo("linux-bash"), row);
  if (row.available === false) return;
  assert.throws(() => assertFlowProfileNameFree("linux-bash"), /built in/);
  const { driver, target } = resolveProfile({ on: "linux-bash" });
  assert.deepEqual(driver.info, row);
  assert.equal(target.on, row.on);
  assert.equal(target.distro, row.distro);
  assert.equal(target.version, row.version);
});

test("native Bash discovery respects an unavailable explicit override", { skip: !["linux", "darwin"].includes(process.platform) }, (t) => {
  const alias = process.platform === "darwin" ? "macos-bash" : "linux-bash";
  const { on } = profileInfo(alias);
  const previous = process.env.HOST_BASH_EXE;
  t.after(() => { if (previous === undefined) delete process.env.HOST_BASH_EXE; else process.env.HOST_BASH_EXE = previous; });
  process.env.HOST_BASH_EXE = path.join(os.tmpdir(), "missing-bash-" + process.pid);
  assert.deepEqual(listHostEnvironments(), []);
  assert.equal(listUnavailableHostEnvironments()[0].on, on);
  assert.equal(profileInfo(alias).available, false);
  assert.throws(() => resolveHostEnvironment({ on }), { code: "PROFILE_UNAVAILABLE", message: /HOST_BASH_EXE/ });
});

test("missing PowerShell 7 and Git Bash are listed as unavailable with a reason", { skip: process.platform !== "win32" }, async (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "host-no-tools-"));
  const keys = ["PATH", "Path", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "HOST_PWSH_EXE", "HOST_GIT_BASH_EXE"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(empty, { recursive: true, force: true });
  });
  for (const key of keys) delete process.env[key];
  process.env.PATH = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  for (const key of ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]) process.env[key] = empty;

  const names = listHostEnvironments().map((item) => item.on);
  assert.equal(names.includes("windows-pwsh"), false);
  assert.equal(names.includes("windows-bash"), false);
  const unavailable = listUnavailableHostEnvironments();
  assert.deepEqual(unavailable.map((item) => item.on), ["windows-bash", "windows-pwsh", "windows-pwsh-admin"]);
  assert.match(unavailable[1].hint, /winget install Microsoft\.PowerShell|HOST_PWSH_EXE/);
  const rows = listProfileInfos().filter((row) => row.available === false).map(({ on, capabilities }) => ({ on, capabilities }));
  assert.deepEqual(rows, [
    { on: "windows-bash", capabilities: [] },
    { on: "windows-pwsh", capabilities: [] },
    { on: "windows-pwsh-admin", capabilities: [] },
  ]);
  assert.throws(() => resolveHostEnvironment({ on: "windows-pwsh" }), (error) => error.code === "PROFILE_UNAVAILABLE" && /PowerShell 7/.test(error.message));
  assert.throws(() => resolveHostEnvironment({ on: "windows-bash" }), (error) => error.code === "PROFILE_UNAVAILABLE" && error.details.on === "windows-bash");
  // The code survives the run and file APIs, not only the resolver.
  for (const edit of [
    'return await host.run({ on: "windows-pwsh" }, "1");',
    'return await host.read({ on: "windows-bash" }, "C:/Windows/win.ini");',
  ]) {
    await assert.rejects(() => runHostEdit(edit), (error) => error.code === "PROFILE_UNAVAILABLE");
  }
});

