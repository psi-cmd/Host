import test from "node:test";
import assert from "node:assert/strict";
import {
  applyHostLinkPatch,
  createHostLinkFileOps,
} from "./link-files.mjs";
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
  const ops = createHostLinkFileOps({ fileOps });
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

test("host.replace routes to a connected profile instead of the Host filesystem", async (t) => {
  const name = "replace-files-test";
  const connectionId = "replace-files-test-connection";
  const fileOps = memoryFileOps({});
  attachConnectedProfile(name, { description: "test connected profile", execute() { throw new Error("no shell in this test"); } }, { connectionId, shell: "sh", fileOps });
  t.after(() => detachConnectedProfile(name, connectionId));

  const file = "/remote/CMakeLists.txt";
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
    `const read = await host.read(${on}, ${JSON.stringify(file)});`,
    "return { replaced, ambiguous, text: read.text };",
  ].join("\n");
  const result = await runHostEdit(source);
  assert.equal(result.error ?? null, null);
  assert.deepEqual(result.value.replaced, { path: file, bytes: 58, replaced: 1 });
  assert.equal(result.value.ambiguous, "HOST_REPLACE_AMBIGUOUS_MATCH");
  assert.equal(result.value.text, "if(TQLLM_BW)\n  list(APPEND ARCH ${TQLLM_BW_ARCH})\nendif()\n");
  assert.equal(fileOps.files.get(file).toString("utf8"), result.value.text);
});

test("connected profile raw bang write and patch go through its file RPC", async (t) => {
  const name = "bang-files-test";
  const connectionId = "bang-files-test-connection";
  const fileOps = memoryFileOps({});
  attachConnectedProfile(name, { description: "test connected profile", execute() { throw new Error("no shell in this test"); } }, { connectionId, shell: "sh", fileOps });
  t.after(() => detachConnectedProfile(name, connectionId));

  const file = "/remote/raw body.txt";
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
    "*** Add File: /remote/added.txt",
    "+added",
    "*** End Patch",
    "! <EOF>",
    `return host.profiles.get(${JSON.stringify(name)});`,
  ].join("\n");
  const result = await runHostEdit(source);
  assert.equal(result.error ?? null, null);
  assert.deepEqual(result.value.capabilities, ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"]);
  assert.equal(fileOps.files.get(file).toString("utf8"), "'single' \"double\" `tick` ${literal}\nnew\n");
  assert.equal(fileOps.files.get("/remote/added.txt").toString("utf8"), "added\n");
});
