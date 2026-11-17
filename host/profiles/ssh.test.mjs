import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSshHelperInput } from "./ssh.mjs";
import { PROFILE_HELPERS } from "./helpers.mjs";

test("ssh options map to both ssh and scp spellings", () => {
  const ssh = normalizeSshHelperInput({
    host: "10.0.0.8",
    user: "alice",
    port: 2222,
    identityFile: "C:/keys/lab",
    proxyJump: "jump",
    configFile: "C:/ssh/config",
    sshArgs: ["-o", "BatchMode=yes", "-oStrictHostKeyChecking=no", "-v"],
    scpArgs: ["-C"],
  });
  assert.deepEqual(ssh.args, [
    "-F", "C:/ssh/config", "-p", "2222", "-i", "C:/keys/lab", "-J", "jump", "-l", "alice",
    "-o", "BatchMode=yes", "-oStrictHostKeyChecking=no", "-v",
  ]);
  // scp takes -P for the port, only the -o options of sshArgs, then scpArgs.
  assert.deepEqual(ssh.scpArgs, [
    "-F", "C:/ssh/config", "-P", "2222", "-i", "C:/keys/lab", "-J", "jump",
    "-o", "BatchMode=yes", "-oStrictHostKeyChecking=no", "-C",
  ]);
  assert.equal(ssh.target, "10.0.0.8");
  assert.equal(ssh.remoteTarget, "alice@10.0.0.8");
});

test("ssh helper input is validated", () => {
  assert.equal(normalizeSshHelperInput("gpu-lab").remoteTarget, "gpu-lab");
  assert.throws(() => normalizeSshHelperInput({}), /requires target or host/);
  assert.throws(() => normalizeSshHelperInput({ target: "a", host: "b" }), /not conflicting values/);
  assert.throws(() => normalizeSshHelperInput({ target: "a", sshArgs: "-v" }), /sshArgs must be an array/);
  assert.throws(() => PROFILE_HELPERS.ssh.bash({ target: "a", bashExe: " " }), /bashExe is empty/);
});

test("ssh adapters declare run, console and file operations", () => {
  for (const make of [PROFILE_HELPERS.ssh.bash, PROFILE_HELPERS.ssh.pwsh]) {
    const adapter = make("lab");
    assert.equal(typeof adapter.oneShot, "function");
    assert.equal(typeof adapter.console.spawn, "function");
    for (const method of ["read", "readBytes", "write", "writeBytes", "replace", "patch"]) {
      assert.equal(typeof adapter.fileOps[method], "function", method);
    }
  }
});
