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
  resolveHostPath,
} from "../host-fs.mjs";
import { applyChunksToText, parsePatch, PatchParseError, seekSequence } from "../host-v4a.mjs";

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
  assert.equal(joined.native, path.win32.join("C:\\tmp\\app", "src", "a.ts"));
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
const patch = [
  "*** Begin Patch",
  "*** Add File: hello.txt",
  "+Hello world",
  "*** Update File: keep.txt",
  "@@",
  "-old",
  "+new",
  "*** Delete File: hello.txt",
  "*** End Patch",
].join("\\n");
return await host.patch(patch);
`);
    assert.equal(result.value.added.length, 1);
    assert.equal(result.value.modified.length, 1);
    assert.equal(result.value.deleted.length, 1);
    assert.equal(await fs.readFile(path.join(dir, "keep.txt"), "utf8"), "new\n");
    await assert.rejects(() => fs.stat(path.join(dir, "hello.txt")));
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
