import test from "node:test";
import assert from "node:assert/strict";
import {
  applyHostLinkPatch,
  createHostLinkFileOps,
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
import { missingRequirement } from "./testing/requirements.mjs";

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

function memoryFileOps(seed = {}) {
  const files = new Map(Object.entries(seed).map(([path, text]) => [path, Buffer.from(text, "utf8")]));
  const writes = [];
  return {
    files,
    writes,
    async readBytes(path, { missingOk } = {}) {
      if (files.has(path)) return files.get(path);
      if (missingOk) return null;
      throw new Error(`missing ${path}`);
    },
    async writeBytes(path, bytes) {
      writes.push(path);
      files.set(path, Buffer.from(bytes));
    },
    async remove(path) {
      files.delete(path);
    },
  };
}

test("HostLink replace keeps host.replace's exact-match contract", async () => {
  const fileOps = memoryFileOps({ "/r/a.txt": "one two one\n", "/r/b.txt": "alpha\n" });
  const ops = createHostLinkFileOps({ shell: "sh", fileOps });
  const text = (path) => fileOps.files.get(path).toString("utf8");

  assert.deepEqual(await ops.replace("/r/b.txt", "alpha", "beta"), { path: "/r/b.txt", bytes: 5, replaced: 1 });
  assert.equal(text("/r/b.txt"), "beta\n");

  await assert.rejects(() => ops.replace("/r/a.txt", "one", "1"), (error) => {
    assert.equal(error.code, "HOST_REPLACE_AMBIGUOUS_MATCH");
    assert.deepEqual(error.details, { matches: 2 });
    assert.match(error.message, /\/r\/a\.txt/);
    return true;
  });
  await assert.rejects(() => ops.replace("/r/a.txt", "three", "3"), { code: "HOST_REPLACE_NO_MATCH" });
  await assert.rejects(() => ops.replace("/r/a.txt", "", "x"), /non-empty/);
  await assert.rejects(() => ops.replace("/r/missing.txt", "a", "b"), /file not found: \/r\/missing\.txt/);
  assert.equal(text("/r/a.txt"), "one two one\n");
  assert.deepEqual(fileOps.writes, ["/r/b.txt"]);

  assert.deepEqual(await ops.replace("/r/a.txt", "one", "1", { replaceAll: true }), {
    path: "/r/a.txt",
    bytes: 8,
    replaced: 2,
  });
  assert.equal(text("/r/a.txt"), "1 two 1\n");
});

test("host.replace routes to a connected profile instead of the Host filesystem", { skip: missingRequirement("git-bash") }, async (t) => {
  const name = "replace-files-test";
  const connectionId = "replace-files-test-connection";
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

  const dir = `/tmp/host-link-replace-${process.pid}`;
  const file = `${dir}/CMakeLists.txt`;
  const on = JSON.stringify({ on: name });
  const source = [
    `! ${name} write ${file}`,
    "if(TQLLM_BW)",
    "  set(ARCH ${TQLLM_BW_ARCH})",
    "endif()",
    "! <EOF>",
    `const replaced = await host.replace(${on}, ${JSON.stringify(file)}, "set(ARCH", "list(APPEND ARCH");`,
    "let ambiguous = null;",
    `try { await host.replace(${on}, ${JSON.stringify(file)}, "ARCH", "X"); } catch (error) { ambiguous = error.code; }`,
    `const read = await host.run({ on: ${JSON.stringify(name)} }, ${JSON.stringify(`cat < '${file}'`)});`,
    `await host.run({ on: ${JSON.stringify(name)} }, ${JSON.stringify(`rm -rf '${dir}'`)});`,
    "return { replaced, ambiguous, text: read.stdout };",
  ].join("\n");
  const result = await runHostEdit(source);
  assert.equal(result.error ?? null, null);
  assert.deepEqual(result.value.replaced, { path: file, bytes: 58, replaced: 1 });
  assert.equal(result.value.ambiguous, "HOST_REPLACE_AMBIGUOUS_MATCH");
  assert.equal(result.value.text, "if(TQLLM_BW)\n  list(APPEND ARCH ${TQLLM_BW_ARCH})\nendif()\n");
});

test("connected profile raw bang write and patch lower through the profile shell", { skip: missingRequirement("git-bash") }, async (t) => {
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
  assert.deepEqual(result.value.row.capabilities, ["run", "write", "replace", "patch"]);
  assert.equal(result.value.status, 0);
  assert.equal(result.value.text, "'single' \"double\" `tick` ${literal}\nnew\n");
});

test("connected pwsh profile raw bang write and patch use built-in PowerShell file primitives", { skip: process.platform !== "win32" || missingRequirement("pwsh") }, async (t) => {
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
  assert.deepEqual(result.value.row.capabilities, ["run", "write", "replace", "patch"]);
  assert.equal(result.value.status, 0);
  assert.equal(result.value.text, "alpha ${literal}\nnew\n");
});
