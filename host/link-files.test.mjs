import test from "node:test";
import assert from "node:assert/strict";
import {
  applyHostLinkPatch,
  hostLinkDeleteCommand,
  hostLinkReadTextCommand,
  hostLinkWriteTextCommand,
} from "./link-files.mjs";
import { resolveHostEnvironment } from "./environments.mjs";
import {
  attachConnectedProfile,
  detachConnectedProfile,
  runHostEdit,
} from "./runtime.mjs";

function memoryBackend(seed = {}) {
  const files = new Map(Object.entries(seed));
  const writes = [];
  const removes = [];
  return {
    files,
    writes,
    removes,
    async readOptional(path) {
      return files.has(path) ? files.get(path) : null;
    },
    async write(path, text) {
      writes.push({ path, text });
      files.set(path, text);
    },
    async remove(path) {
      removes.push(path);
      files.delete(path);
    },
  };
}

test("HostLink shell file commands keep payload bytes out of shell syntax", () => {
  const body = "'single' \"double\" `tick` ${literal}\nsecond\n";
  const sh = hostLinkWriteTextCommand("sh", "/tmp/a b.txt", body);
  const pwsh = hostLinkWriteTextCommand("pwsh", "C:\\Temp\\a b.txt", body);
  assert.doesNotMatch(sh, /single|double|literal/);
  assert.doesNotMatch(pwsh, /single|double|literal/);
  assert.match(sh, /base64 -d/);
  assert.match(sh, /base64 -D/);
  assert.match(pwsh, /FromBase64String/);
  assert.match(hostLinkReadTextCommand("sh", "/tmp/a b.txt"), /base64/);
  assert.match(hostLinkReadTextCommand("pwsh", "C:\\Temp\\a b.txt"), /ToBase64String/);
  assert.match(hostLinkDeleteCommand("sh", "/tmp/a b.txt"), /rm -f/);
  assert.match(hostLinkDeleteCommand("pwsh", "C:\\Temp\\a b.txt"), /Remove-Item/);
});

test("HostLink V4A patch preflights then applies add update delete and move", async () => {
  const backend = memoryBackend({
    "keep.txt": "old\n",
    "gone.txt": "bye\n",
    "move.txt": "from\n",
  });
  const patch = [
    "*** Begin Patch",
    "*** Update File: keep.txt",
    "@@",
    "-old",
    "+new",
    "*** Delete File: gone.txt",
    "*** Update File: move.txt",
    "*** Move to: moved.txt",
    "@@",
    "-from",
    "+moved",
    "*** Add File: add.txt",
    "+added",
    "*** End Patch",
  ].join("\n");
  const result = await applyHostLinkPatch(patch, backend);
  assert.equal(backend.files.get("keep.txt"), "new\n");
  assert.equal(backend.files.get("add.txt"), "added\n");
  assert.equal(backend.files.get("moved.txt"), "moved\n");
  assert.equal(backend.files.has("move.txt"), false);
  assert.equal(backend.files.has("gone.txt"), false);
  assert.deepEqual(result.added, [{ path: "add.txt", bytes: 6 }]);
  assert.ok(result.modified.some((row) => row.path === "keep.txt"));
  assert.ok(result.modified.some((row) => row.path === "move.txt" && row.movedTo === "moved.txt"));
  assert.deepEqual(result.deleted, [{ path: "gone.txt" }]);
});

test("HostLink V4A patch hunk mismatch performs no remote mutations", async () => {
  const backend = memoryBackend({ "a.txt": "actual\n", "b.txt": "stable\n" });
  const patch = [
    "*** Begin Patch",
    "*** Update File: b.txt",
    "@@",
    "-stable",
    "+changed",
    "*** Update File: a.txt",
    "@@",
    "-expected",
    "+nope",
    "*** End Patch",
  ].join("\n");
  await assert.rejects(() => applyHostLinkPatch(patch, backend), /Failed to find expected lines/i);
  assert.equal(backend.files.get("a.txt"), "actual\n");
  assert.equal(backend.files.get("b.txt"), "stable\n");
  assert.deepEqual(backend.writes, []);
  assert.deepEqual(backend.removes, []);
});

test("connected profile raw bang write and patch lower through the profile shell", async (t) => {
  const name = "bang-files-test";
  const connectionId = "bang-files-test-connection";
  const shellExe = process.platform === "win32"
    ? resolveHostEnvironment({ on: "windows-bash" }).exe
    : "/bin/sh";
  const shellArgs = process.platform === "win32"
    ? (command) => ["--noprofile", "--norc", "-c", command]
    : (command) => ["-c", command];
  attachConnectedProfile(name, {
    description: "test connected sh profile",
    oneShot(command) {
      return { exe: shellExe, args: shellArgs(command) };
    },
  }, { connectionId, shell: "sh" });
  t.after(() => detachConnectedProfile(name, connectionId));

  const dir = `/tmp/host-link-bang-files-${process.pid}`;
  const file = `${dir}/raw body.txt`;
  const source = [
    `! ${name} write ${file}`,
    "'single' \"double\" `tick` ${literal}",
    "old",
    "! <EOF>",
    `! ${name} patch`,
    "*** Begin Patch",
    `*** Update File: ${file}`,
    "@@",
    "-old",
    "+new",
    "*** Add File: /tmp/host-link-bang-files-added.txt",
    "+added",
    "*** End Patch",
    "! <EOF>",
    `const row = host.profiles.get(${JSON.stringify(name)});`,
    `const read = await host.run({ on: ${JSON.stringify(name)} }, ${JSON.stringify(`cat < '${file}'`)});`,
    `await host.run({ on: ${JSON.stringify(name)} }, ${JSON.stringify(`rm -rf '${dir}' /tmp/host-link-bang-files-added.txt`)});`,
    "return { row, status: read.status, text: read.stdout };",
  ].join("\n");
  const result = await runHostEdit(source);
  assert.deepEqual(result.value.row.capabilities, ["run", "write", "patch"]);
  assert.equal(result.value.status, 0);
  assert.equal(result.value.text, "'single' \"double\" `tick` ${literal}\nnew\n");
});

test("connected pwsh profile raw bang write and patch use built-in PowerShell file primitives", { skip: process.platform !== "win32" }, async (t) => {
  const name = "bang-files-pwsh-test";
  const connectionId = "bang-files-pwsh-test-connection";
  attachConnectedProfile(name, {
    description: "test connected pwsh profile",
    oneShot(command) {
      return {
        exe: "pwsh.exe",
        args: ["-NoLogo", "-NoProfile", "-Command", command],
      };
    },
  }, { connectionId, shell: "pwsh" });
  t.after(() => detachConnectedProfile(name, connectionId));

  const root = String(process.env.TEMP || "C:/Windows/Temp").replaceAll("\\", "/");
  const dir = `${root}/host-link-pwsh-files-${process.pid}`;
  const file = `${dir}/raw body.txt`;
  const source = [
    `! ${name} write ${file}`,
    "alpha ${literal}",
    "old",
    "! <EOF>",
    `! ${name} patch`,
    "*** Begin Patch",
    `*** Update File: ${file}`,
    "@@",
    "-old",
    "+new",
    "*** End Patch",
    "! <EOF>",
    `const read = await host.run({ on: ${JSON.stringify(name)} }, ${JSON.stringify(`[Console]::Write([IO.File]::ReadAllText('${file.replaceAll("'", "''")}'))`)});`,
    `await host.run({ on: ${JSON.stringify(name)} }, ${JSON.stringify(`Remove-Item -LiteralPath '${dir.replaceAll("'", "''")}' -Recurse -Force`)});`,
    "return { row: host.profiles.get('bang-files-pwsh-test'), status: read.status, text: read.stdout };",
  ].join("\n");
  const result = await runHostEdit(source);
  assert.deepEqual(result.value.row.capabilities, ["run", "write", "patch"]);
  assert.equal(result.value.status, 0);
  assert.equal(result.value.text, "alpha ${literal}\nnew\n");
});
