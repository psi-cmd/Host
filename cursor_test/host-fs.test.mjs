import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeAllHostSessions, HostEditError, HOST_KIND, runHostEdit } from "../js-shell-runtime.mjs";
import {
  classifyHostPath,
  cwdForKind,
  DEFAULT_FILE_WSL_DISTRO,
  DEFAULT_FILE_WSL_USER,
  pathMutexSize,
  resolveHostPath,
  sliceUtf8Bytes,
  withPathLocks,
} from "../host-fs.mjs";
import { applyChunksToText, detectNewline, parsePatch, PatchParseError, seekSequence } from "../host-v4a.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "host-fs-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await closeAllHostSessions("test done");
  }
}

test("classifyHostPath splits Windows, POSIX, UNC, and relative", () => {
  assert.equal(classifyHostPath("C:\\Users\\a"), "windows");
  assert.equal(classifyHostPath("C:/Users/a"), "windows");
  assert.equal(classifyHostPath("\\\\wsl$\\Ubuntu\\home\\a"), "wsl-unc");
  assert.equal(classifyHostPath("/mnt/c/Users/a"), "mnt-drive");
  assert.equal(classifyHostPath("/home/psi-cmd/a"), "posix");
  assert.equal(classifyHostPath("~/work"), "home");
  assert.equal(classifyHostPath("src/a.ts"), "relative");
});

test("resolveHostPath maps /mnt/c and POSIX silently", () => {
  const mnt = resolveHostPath("/mnt/c/Users/foo");
  assert.equal(mnt.kind, "windows");
  assert.equal(mnt.native, "C:\\Users\\foo");

  const posix = resolveHostPath("/home/psi-cmd/work");
  assert.equal(posix.kind, "wsl");
  assert.equal(posix.distro, DEFAULT_FILE_WSL_DISTRO);
  assert.equal(posix.posix, "/home/psi-cmd/work");
  if (process.platform === "win32") {
    assert.equal(posix.native, `\\\\wsl$\\${DEFAULT_FILE_WSL_DISTRO}\\home\\psi-cmd\\work`);
  }

  const home = resolveHostPath("~/app");
  assert.equal(home.posix, `/home/${DEFAULT_FILE_WSL_USER}/app`);
});

test("resolveHostPath relative requires workspace; rejects ..", () => {
  assert.throws(() => resolveHostPath("src/a.ts"), /workspace\.set/);
  const workspace = resolveHostPath("C:/tmp/app");
  const joined = resolveHostPath("src/a.ts", { workspace });
  assert.equal(joined.native, path.join(workspace.native, "src", "a.ts"));
  assert.throws(() => resolveHostPath("../secret", { workspace }), /\.\./);
});

test("second WSL distro makes distro-less POSIX paths throw", () => {
  const seen = new Set();
  resolveHostPath("\\\\wsl$\\other-distro\\home\\a", { seenWslDistros: seen });
  assert.throws(
    () => resolveHostPath("/home/a", { seenWslDistros: seen }),
    /second WSL distro/,
  );
  const explicit = resolveHostPath("/home/a", { distro: "other-distro", seenWslDistros: seen });
  assert.equal(explicit.distro, "other-distro");
});

test("cwdForKind converts Windows workspace for wsl spawn", () => {
  const record = resolveHostPath("C:/work/app");
  assert.equal(cwdForKind(record, "windows"), "C:\\work\\app");
  assert.equal(cwdForKind(record, "wsl"), "/mnt/c/work/app");
});

test("parsePatch matches Codex add/delete/update/move", () => {
  const parsed = parsePatch(`*** Begin Patch
*** Add File: path/add.py
+abc
+def
*** Delete File: path/delete.py
*** Update File: path/update.py
*** Move to: path/update2.py
@@ def f():
- pass
+ return 123
*** End Patch`);
  assert.deepEqual(parsed.hunks, [
    { type: "add", path: "path/add.py", contents: "abc\ndef\n" },
    { type: "delete", path: "path/delete.py" },
    {
      type: "update",
      path: "path/update.py",
      movePath: "path/update2.py",
      chunks: [
        {
          changeContext: "def f():",
          oldLines: [" pass"],
          newLines: [" return 123"],
          isEndOfFile: false,
        },
      ],
    },
  ]);
});

test("parsePatch allows missing first @@ and empty patch", () => {
  const parsed = parsePatch(`*** Begin Patch
*** Update File: file2.py
 import foo
+bar
*** End Patch`);
  assert.deepEqual(parsed.hunks[0].chunks[0], {
    changeContext: undefined,
    oldLines: ["import foo"],
    newLines: ["import foo", "bar"],
    isEndOfFile: false,
  });
  assert.deepEqual(parsePatch("*** Begin Patch\n*** End Patch").hunks, []);
});

test("parsePatch rejects empty update hunk and lenient heredoc", () => {
  assert.throws(
    () => parsePatch("*** Begin Patch\n*** Update File: test.py\n*** End Patch"),
    PatchParseError,
  );
  const inner = `*** Begin Patch
*** Update File: file2.py
 import foo
+bar
*** End Patch`;
  const wrapped = parsePatch(`<<'EOF'\n${inner}\nEOF\n`);
  assert.equal(wrapped.hunks[0].path, "file2.py");
});

test("seekSequence falls back to trim and eof", () => {
  assert.equal(seekSequence(["foo", "bar", "baz"], ["bar", "baz"], 0, false), 1);
  assert.equal(seekSequence(["foo ", "bar\t\t"], ["foo", "bar"], 0, false), 0);
  assert.equal(seekSequence([" foo ", " bar\t"], ["foo", "bar"], 0, false), 0);
  assert.equal(seekSequence(["just one line"], ["too", "many", "lines"], 0, false), -1);
});

test("applyChunksToText updates a function body", () => {
  const parsed = parsePatch(`*** Begin Patch
*** Update File: path/update.py
@@ def f():
- pass
+ return 123
*** End Patch`);
  const next = applyChunksToText("def f():\n pass\n", parsed.hunks[0].chunks, "path/update.py");
  assert.equal(next, "def f():\n return 123\n");
});

test("host.read/write/replace and workspace persist on the flow id", async () => {
  await withTempDir(async (dir) => {
    const first = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
await host.write("a.txt", "alpha\\nbeta\\nalpha\\n");
const once = await host.replace("a.txt", "beta", "BETA");
let uniqueErr = "";
try { await host.replace("a.txt", "alpha", "A"); } catch (error) { uniqueErr = error.message; }
const all = await host.replace("a.txt", "alpha", "A", { replaceAll: true });
const src = await host.read("a.txt");
return { workspace: host.workspace.get(), once, all, uniqueErr, text: src.text, bytes: src.bytes };
`);
    assert.equal(String(first.value.workspace).toLowerCase(), String(dir).toLowerCase());
    assert.equal(first.value.once.replaced, 1);
    assert.equal(first.value.all.replaced, 2);
    assert.match(first.value.uniqueErr, /2 matches/);
    assert.equal(first.value.text, "A\nBETA\nA\n");

    const second = await runHostEdit(`return { workspace: host.workspace.get(), text: (await host.read("a.txt")).text };`, {
      id: first.id,
    });
    assert.equal(String(second.value.workspace).toLowerCase(), String(dir).toLowerCase());
    assert.equal(second.value.text, "A\nBETA\nA\n");

    await runHostEdit(`await host.close(); return 1;`, { id: first.id });
    const after = await runHostEdit(`return { workspace: host.workspace.get() };`, { id: first.id });
    assert.equal(after.value.workspace, null);
  });
});

test("relative read without workspace throws; absolute does not", async () => {
  await withTempDir(async (dir) => {
    const abs = path.join(dir, "abs.txt");
    await fs.writeFile(abs, "hello", "utf8");
    await assert.rejects(
      () => runHostEdit(`await host.read("rel.txt"); return 1;`),
      HostEditError,
    );
    const result = await runHostEdit(`return await host.read(${JSON.stringify(abs)});`);
    assert.equal(result.value.text, "hello");
    assert.equal(result.value.bytes, 5);
  });
});

test("host.patch add/update/delete V4A", async () => {
  await withTempDir(async (dir) => {
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
await host.write("keep.txt", "old\\n");
await host.write("gone.txt", "x\\n");
const patch = [
  "*** Begin Patch",
  "*** Add File: hello.txt",
  "+Hello world",
  "*** Update File: keep.txt",
  "@@",
  "-old",
  "+new",
  "*** Delete File: gone.txt",
  "*** End Patch",
].join("\\n");
return await host.patch(patch);
`);
    assert.equal(result.value.added.length, 1);
    assert.equal(result.value.modified.length, 1);
    assert.equal(result.value.deleted.length, 1);
    assert.equal(await fs.readFile(path.join(dir, "keep.txt"), "utf8"), "new\n");
    assert.equal(await fs.readFile(path.join(dir, "hello.txt"), "utf8"), "Hello world\n");
    await assert.rejects(() => fs.stat(path.join(dir, "gone.txt")));
  });
});

test("applyChunksToText keeps CRLF on an existing file", () => {
  const parsed = parsePatch(`*** Begin Patch
*** Update File: file.txt
@@
-one
+ONE
*** End Patch`);
  const next = applyChunksToText("one\r\ntwo\r\nthree\r\n", parsed.hunks[0].chunks, "file.txt");
  assert.equal(detectNewline(next), "\r\n");
  assert.equal(next, "ONE\r\ntwo\r\nthree\r\n");
});

test("parallel replace on one file does not drop an update", async () => {
  await withTempDir(async (dir) => {
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
await host.write("t.txt", "a=0\\nb=0\\n");
const [left, right] = await Promise.all([
  host.replace("t.txt", "a=0", "a=1"),
  host.replace("t.txt", "b=0", "b=1"),
]);
return { text: (await host.read("t.txt")).text, left: left.replaced, right: right.replaced };
`);
    assert.equal(result.value.left, 1);
    assert.equal(result.value.right, 1);
    assert.equal(result.value.text, "a=1\nb=1\n");
  });
});

test("host.patch is failure-atomic across files", async () => {
  await withTempDir(async (dir) => {
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
await host.write("a.txt", "A0\\n");
await host.write("b.txt", "B0\\n");
const patch = [
  "*** Begin Patch",
  "*** Update File: a.txt",
  "@@",
  "-A0",
  "+A1",
  "*** Update File: b.txt",
  "@@",
  "-NOPE",
  "+B1",
  "*** End Patch",
].join("\\n");
let error = "";
try { await host.patch(patch); } catch (err) { error = err.message; }
return {
  error,
  a: (await host.read("a.txt")).text,
  b: (await host.read("b.txt")).text,
};
`);
    assert.match(result.value.error, /Failed to find expected lines/);
    assert.equal(result.value.a, "A0\n");
    assert.equal(result.value.b, "B0\n");
  });
});

test("atomic write preserves posix mode when chmod works", async () => {
  await withTempDir(async (dir) => {
    const script = path.join(dir, "script.sh");
    await fs.writeFile(script, "#!/bin/sh\necho hi\n", "utf8");
    await fs.chmod(script, 0o755);
    const before = (await fs.stat(script)).mode & 0o777;
    await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
await host.replace("script.sh", "hi", "ok");
return 1;
`);
    const after = (await fs.stat(script)).mode & 0o777;
    assert.equal(after, before);
    assert.equal(await fs.readFile(script, "utf8"), "#!/bin/sh\necho ok\n");
  });
});

test("host.read supports a line range on a file larger than the default cap", async () => {
  await withTempDir(async (dir) => {
    const lines = Array.from({ length: 20 }, (_, i) => `L${i + 1}`);
    await fs.writeFile(path.join(dir, "big.txt"), `${lines.join("\n")}\n`, "utf8");
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
const part = await host.read("big.txt", { startLine: 2, endLine: 3 });
return { text: part.text, bytes: part.bytes };
`);
    assert.equal(result.value.text, "L2\nL3\n");
  });
});

test("symlink is rejected without following", async () => {
  await withTempDir(async (dir) => {
    const target = path.join(dir, "target.txt");
    const link = path.join(dir, "link.txt");
    await fs.writeFile(target, "secret\n", "utf8");
    try {
      await fs.symlink(target, link);
    } catch {
      return;
    }
    await assert.rejects(
      () =>
        runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
await host.read("link.txt");
return 1;
`),
      /symlink unsupported/,
    );
    assert.equal(await fs.readFile(target, "utf8"), "secret\n");
  });
});

test("host.run without cwd uses workspace after set", async () => {
  await withTempDir(async (dir) => {
    const pwd = HOST_KIND === "windows" ? "(Get-Location).Path" : "pwd";
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
const here = await host.run(${JSON.stringify(pwd)});
return { stdout: here.stdout, status: here.status };
`);
    assert.equal(result.value.status, 0);
    const out = String(result.value.stdout).replace(/\//g, "\\");
    const marker = dir.replace(/\//g, "\\");
    assert.ok(out.toLowerCase().includes(path.basename(dir).toLowerCase()), out);
    assert.ok(out.length > 0);
    void marker;
  });
});

test("sliceUtf8Bytes is UTF-8 code-point aligned", () => {
  const text = "A😀B";
  assert.equal(Buffer.byteLength(text, "utf8"), 6);
  assert.equal(sliceUtf8Bytes(text, 1, 4), "😀");
  assert.equal(sliceUtf8Bytes(text, 0, 1), "A");
  assert.equal(sliceUtf8Bytes(text, 5, 1), "B");
  assert.throws(() => sliceUtf8Bytes(text, 1, 1), /splits a UTF-8 code point/);
  assert.throws(() => sliceUtf8Bytes(text, 2, 1), /splits a UTF-8 code point/);
});

test("host.read offset/length uses UTF-8 bytes", async () => {
  await withTempDir(async (dir) => {
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
await host.write("emoji.txt", "A😀B");
const ok = await host.read("emoji.txt", { offset: 1, length: 4 });
let splitErr = "";
try { await host.read("emoji.txt", { offset: 1, length: 1 }); } catch (error) { splitErr = error.message; }
return { text: ok.text, bytes: ok.bytes, splitErr };
`);
    assert.equal(result.value.text, "😀");
    assert.equal(result.value.bytes, 4);
    assert.match(result.value.splitErr, /splits a UTF-8 code point/);
  });
});

test("path mutex reclaims the map entry after the tail settles", async () => {
  await withPathLocks(["C:\\tmp\\host-fs-mutex-reclaim"], async () => "ok");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pathMutexSize(), 0);
});

async function wslFileMetaAvailable() {
  if (process.platform !== "win32") return false;
  try {
    const result = await runHostEdit(`
const r = await host.run("echo ok", {
  kind: "wsl",
  distro: ${JSON.stringify(DEFAULT_FILE_WSL_DISTRO)},
  user: ${JSON.stringify(DEFAULT_FILE_WSL_USER)},
});
return { status: r.status, stdout: r.stdout, stderr: r.stderr };
`);
    return Number(result.value.status) === 0;
  } catch {
    return false;
  } finally {
    await closeAllHostSessions("wsl probe done");
  }
}

async function withWslTempDir(fn) {
  const posix = `/tmp/host-fs-${Date.now()}-${cryptoRandom()}`;
  const distro = DEFAULT_FILE_WSL_DISTRO;
  const user = DEFAULT_FILE_WSL_USER;
  const wsl = { kind: "wsl", distro, user };
  const setup = await runHostEdit(`
const r = await host.run(${JSON.stringify(`mkdir -p ${posix}`)}, ${JSON.stringify(wsl)});
return { status: r.status, stderr: r.stderr, stdout: r.stdout };
`);
  if (Number(setup.value.status) !== 0) {
    throw new Error(`WSL mkdir failed: ${(setup.value.stderr || setup.value.stdout || "").trim()}`);
  }
  try {
    return await fn({ posix, distro, user, wsl });
  } finally {
    await runHostEdit(
      `await host.run(${JSON.stringify(`rm -rf ${posix}`)}, ${JSON.stringify(wsl)}); return 1;`,
    ).catch(() => {});
    await closeAllHostSessions("wsl test done");
  }
}

function cryptoRandom() {
  return Math.random().toString(16).slice(2, 10);
}

test("WSL UNC replace/write/patch keep linux mode 755", { timeout: 60_000 }, async (t) => {
  if (!(await wslFileMetaAvailable())) {
    t.skip("file WSL distro is not available");
    return;
  }
  await withWslTempDir(async ({ posix, distro, user, wsl }) => {
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(posix)}, { distro: ${JSON.stringify(distro)}, user: ${JSON.stringify(user)} });
await host.write("script.sh", "#!/bin/sh\\necho hi\\n");
const chmod = await host.run("chmod 755 script.sh && stat -c %a script.sh", ${JSON.stringify(wsl)});
await host.replace("script.sh", "hi", "ok");
const afterReplace = await host.run("stat -c %a script.sh", ${JSON.stringify(wsl)});
await host.write("script.sh", "#!/bin/sh\\necho ok\\n");
const afterWrite = await host.run("stat -c %a script.sh", ${JSON.stringify(wsl)});
const patch = [
  "*** Begin Patch",
  "*** Update File: script.sh",
  "@@",
  "-echo ok",
  "+echo patched",
  "*** End Patch",
].join("\\n");
await host.patch(patch);
const afterPatch = await host.run("stat -c %a script.sh", ${JSON.stringify(wsl)});
const body = await host.read("script.sh");
return {
  chmodStatus: chmod.status,
  before: String(chmod.stdout).trim(),
  afterReplace: String(afterReplace.stdout).trim(),
  afterWrite: String(afterWrite.stdout).trim(),
  afterPatch: String(afterPatch.stdout).trim(),
  text: body.text,
};
`, { timeoutMs: 30_000 });
    assert.equal(result.value.chmodStatus, 0);
    assert.equal(result.value.before, "755");
    assert.equal(result.value.afterReplace, "755");
    assert.equal(result.value.afterWrite, "755");
    assert.equal(result.value.afterPatch, "755");
    assert.match(result.value.text, /echo patched/);
  });
});

test("WSL UNC symlink is rejected as symlink unsupported", { timeout: 60_000 }, async (t) => {
  if (!(await wslFileMetaAvailable())) {
    t.skip("file WSL distro is not available");
    return;
  }
  await withWslTempDir(async ({ posix, distro, user, wsl }) => {
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(posix)}, { distro: ${JSON.stringify(distro)}, user: ${JSON.stringify(user)} });
await host.write("target.txt", "secret\\n");
const link = await host.run("ln -s target.txt link.txt", ${JSON.stringify(wsl)});
let error = "";
try { await host.read("link.txt"); } catch (err) { error = err.message; }
const target = await host.read("target.txt");
return { linkStatus: link.status, error, target: target.text };
`, { timeoutMs: 30_000 });
    assert.equal(result.value.linkStatus, 0);
    assert.match(result.value.error, /symlink unsupported/);
    assert.equal(result.value.target, "secret\n");
  });
});


