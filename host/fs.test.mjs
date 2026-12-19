import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listHostEnvironments } from "./environments.mjs";
import { closeAllHostSessions, HostEditError, runHostEdit } from "./runtime.mjs";
import {
  classifyHostPath,
  cwdForProfile,
  DEFAULT_FILE_WSL_USER,
  pathMutexSize,
  resolveHostPath,
  sliceUtf8Bytes,
  withPathLocks,
} from "./fs.mjs";
import { applyChunksToText, detectNewline, parsePatch, PatchParseError, seekSequence } from "./v4a.mjs";
import { missingRequirement } from "./testing/requirements.mjs";

const UBUNTU_FILE_ENV = Object.freeze({ on: "wsl-ubuntu", platform: "wsl", distro: "Ubuntu", user: "dev" });
const WINDOWS_FILE_ENV = Object.freeze({ on: "windows-bash", platform: "windows", distro: "Windows", user: "Windows" });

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
  assert.equal(classifyHostPath("/home/dev/a"), "posix");
  assert.equal(classifyHostPath("~/work"), "home");
  assert.equal(classifyHostPath("src/a.ts"), "relative");
});

test("resolveHostPath has no implicit WSL distro", () => {
  const mnt = resolveHostPath("/mnt/c/Users/foo");
  if (process.platform === "win32") {
    assert.equal(mnt.kind, "windows");
    assert.equal(mnt.native, "C:\\Users\\foo");
  } else {
    assert.equal(mnt.kind, "posix");
    assert.equal(mnt.native, "/mnt/c/Users/foo");
  }

  if (process.platform === "win32") {
    assert.throws(() => resolveHostPath("/home/dev/work"), /has no environment/);
    assert.throws(() => resolveHostPath("~/app"), /has no environment/);
  }

  const posix = resolveHostPath("/home/dev/work", { environment: UBUNTU_FILE_ENV });
  assert.equal(posix.kind, "wsl");
  assert.equal(posix.on, "wsl-ubuntu");
  assert.equal(posix.distro, "Ubuntu");
  assert.equal(posix.posix, "/home/dev/work");
  if (process.platform === "win32") {
    assert.equal(posix.native, "\\\\wsl$\\Ubuntu\\home\\dev\\work");
  }

  const home = resolveHostPath("~/app", { environment: UBUNTU_FILE_ENV });
  assert.equal(home.posix, "/home/dev/app");
});

test("native Bash resolves home, mounts and profile-less workspaces", { skip: process.platform === "win32" }, () => {
  const platform = process.platform === "darwin" ? "macos" : "linux";
  const environment = { on: platform + "-bash", platform, cwdStyle: "posix" };
  const home = resolveHostPath("~", { environment });
  assert.equal(home.native, os.homedir());
  assert.equal(home.on, environment.on);
  assert.equal(resolveHostPath("~/a").native, path.join(os.homedir(), "a"));
  const workspace = resolveHostPath("/mnt/c/my project");
  assert.equal(cwdForProfile(workspace, environment), workspace.native);
  assert.equal(resolveHostPath("a", { environment, workspace }).native, "/mnt/c/my project/a");
  assert.equal(resolveHostPath("/mnt/c/a", { environment }).native, "/mnt/c/a");
  assert.throws(() => resolveHostPath("C:/a", { environment }), /belongs to windows/);
});

test("explicit environment fences self-describing paths", () => {
  const ubuntu = resolveHostPath("\\\\wsl$\\Ubuntu\\home\\dev\\a", { environment: UBUNTU_FILE_ENV });
  assert.equal(ubuntu.on, "wsl-ubuntu");
  assert.throws(
    () => resolveHostPath("\\\\wsl$\\Debian\\home\\dev\\a", { environment: UBUNTU_FILE_ENV }),
    /belongs to wsl-debian, not wsl-ubuntu/i,
  );
  assert.throws(() => resolveHostPath("C:/tmp/a", { environment: UBUNTU_FILE_ENV }), /belongs to windows/);
  assert.throws(() => resolveHostPath("/home/a", { environment: WINDOWS_FILE_ENV }), /requires a wsl-<distro>/);
  const mounted = resolveHostPath("/mnt/c/tmp/a", { environment: UBUNTU_FILE_ENV });
  assert.equal(mounted.native, "C:\\tmp\\a");
  assert.equal(mounted.on, "wsl-ubuntu");

  const gitBash = resolveHostPath("/c/Users/foo/work", { environment: WINDOWS_FILE_ENV });
  assert.equal(gitBash.kind, "windows");
  assert.equal(gitBash.native, "C:\\Users\\foo\\work");
  assert.equal(gitBash.on, "windows-bash");

  const wslLiteral = resolveHostPath("/c/Users/foo/work", { environment: UBUNTU_FILE_ENV });
  assert.equal(wslLiteral.kind, "wsl");
  assert.equal(wslLiteral.posix, "/c/Users/foo/work");
});

test("relative paths inherit workspace environment and reject an explicit mismatch", () => {
  assert.throws(() => resolveHostPath("src/a.ts"), /workspace\.set/);
  const workspace = resolveHostPath("/home/dev/work", { environment: UBUNTU_FILE_ENV });
  const joined = resolveHostPath("src/a.ts", { workspace });
  assert.equal(joined.posix, "/home/dev/work/src/a.ts");
  assert.equal(joined.on, "wsl-ubuntu");
  assert.throws(() => resolveHostPath("src/a.ts", { workspace, environment: WINDOWS_FILE_ENV }), /inherits workspace wsl-ubuntu/);
  assert.throws(() => resolveHostPath("../secret", { workspace }), /\.\./);
});
test("cwdForProfile converts a Windows workspace for each locked profile", () => {
  const record = resolveHostPath("C:/work/app");
  assert.equal(cwdForProfile(record, { on: "windows-pwsh", cwdStyle: "windows" }), "C:\\work\\app");
  assert.equal(cwdForProfile(record, { on: "windows-bash", cwdStyle: "git-bash" }), "/c/work/app");
  assert.equal(cwdForProfile(record, { on: "wsl-ubuntu", cwdStyle: "wsl" }), "/mnt/c/work/app");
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

test("applyChunksToText rejects an ambiguous hunk with exact match locations", () => {
  const parsed = parsePatch(`*** Begin Patch
*** Update File: repeated.txt
@@
-same
+changed
*** End Patch`);
  assert.throws(
    () => applyChunksToText("same\nmiddle\nsame\n", parsed.hunks[0].chunks, "repeated.txt"),
    (error) =>
      error?.code === "PATCH_AMBIGUOUS_HUNK_MATCH"
      && /matched multiple locations at lines 1 and 3/.test(error.message),
  );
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

const localBash = listHostEnvironments().find(row => row.via === "native" && row.shell === "bash")?.on;
test("file APIs share the leading { on } environment profile", { skip: !localBash }, async () => {
  await withTempDir(async (dir) => {
    const result = await runHostEdit(`
const on = ${JSON.stringify(localBash)};
host.workspace.set({ on, cwd: ${JSON.stringify(dir)} });
await host.write({ on }, "profile.txt", "alpha\\n");
await host.replace({ on }, "profile.txt", "alpha", "beta");
const patch = [
  "*** Begin Patch",
  "*** Update File: profile.txt",
  "@@",
  "-beta",
  "+gamma",
  "*** End Patch",
].join("\\n");
await host.patch({ on }, patch);
const read = await host.read({ on }, "profile.txt");
let legacyError = "";
try { await host.read("profile.txt", { distro: "Ubuntu" }); } catch (error) { legacyError = error.message; }
return { text: read.text, legacyError };
`);
    assert.equal(result.value.text, "gamma\n");
    assert.match(result.value.legacyError, /leading \{ on/);
  });
});

test("bang write preserves the exact body and supports spaces in a workspace-relative path", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("windows environment profile is unavailable");
    return;
  }
  await withTempDir(async (dir) => {
    const body = "'single' \"double\" `tick` ${literal} C:\\Temp\\x\r\nsecond line\r\n";
    const source = [
      `host.workspace.set({ on: "windows-bash", cwd: ${JSON.stringify(dir)} });`,
      "! windows-bash write folder with spaces/raw body.txt",
      "'single' \"double\" `tick` ${literal} C:\\Temp\\x",
      "second line",
      "! <EOF>",
      'return await host.read({ on: "windows-bash" }, "folder with spaces/raw body.txt");',
    ].join("\r\n");
    const result = await runHostEdit(source);
    assert.equal(result.value.text, body);
    assert.equal(await fs.readFile(path.join(dir, "folder with spaces", "raw body.txt"), "utf8"), body);
  });
});

test("bang patch sends a complete V4A payload through the existing atomic patch API", { skip: missingRequirement("git-bash") }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("windows environment profile is unavailable");
    return;
  }
  await withTempDir(async (dir) => {
    const source = [
      `host.workspace.set({ on: "windows-bash", cwd: ${JSON.stringify(dir)} });`,
      "! windows-bash patch",
      "*** Begin Patch",
      "*** Add File: raw-patch.txt",
      "+first",
      "+second",
      "*** End Patch",
      "! <EOF>",
      'return await host.read({ on: "windows-bash" }, "raw-patch.txt");',
    ].join("\n");
    const result = await runHostEdit(source);
    assert.equal(result.value.text, "first\nsecond\n");
    assert.equal(await fs.readFile(path.join(dir, "raw-patch.txt"), "utf8"), "first\nsecond\n");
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

test("host.patch reports an ambiguous @@ anchor before writing any file", async () => {
  await withTempDir(async (dir) => {
    const originalA = "A0\n";
    const originalB = "section\nB0\nsection\nB2\n";
    await fs.writeFile(path.join(dir, "a.txt"), originalA);
    await fs.writeFile(path.join(dir, "b.txt"), originalB);
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-A0",
      "+A1",
      "*** Update File: b.txt",
      "@@ section",
      "-B0",
      "+B1",
      "*** End Patch",
    ].join("\n");
    await assert.rejects(runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
await host.patch(${JSON.stringify(patch)});
`), error => {
      assert.equal(error.code, "PATCH_AMBIGUOUS_CONTEXT_MATCH");
      assert.deepEqual(error.details.matchLines, [1, 3]);
      assert.equal(error.details.matchMode, "exact");
      assert.match(error.message, /at lines 1 and 3/);
      return true;
    });
    assert.equal(await fs.readFile(path.join(dir, "a.txt"), "utf8"), originalA);
    assert.equal(await fs.readFile(path.join(dir, "b.txt"), "utf8"), originalB);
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

test("host.read supports line-range projection", async () => {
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

test("host.read may load more than 200k characters for internal computation", async () => {
  await withTempDir(async (dir) => {
    const text = `${"x".repeat(260_000)}TAIL`;
    await fs.writeFile(path.join(dir, "large.txt"), text, "utf8");
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
const full = await host.read("large.txt");
return { chars: full.text.length, bytes: full.bytes, tail: full.text.slice(-4) };
`);
    assert.deepEqual(result.value, { chars: text.length, bytes: text.length, tail: "TAIL" });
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

test("host.run without cwd uses workspace after set", { skip: !localBash }, async () => {
  await withTempDir(async (dir) => {
    const result = await runHostEdit(`
host.workspace.set(${JSON.stringify(dir)});
const here = await host.run({ on: ${JSON.stringify(localBash)} }, "pwd");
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

const TEST_WSL_ON = "wsl-ubuntu";

async function wslFileMetaAvailable() {
  if (process.platform !== "win32") return false;
  try {
    const result = await runHostEdit(`
const r = await host.run({ on: ${JSON.stringify(TEST_WSL_ON)}, user: ${JSON.stringify(DEFAULT_FILE_WSL_USER)} }, "echo ok");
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
  const user = DEFAULT_FILE_WSL_USER;
  const wsl = { on: TEST_WSL_ON, user };
  const setup = await runHostEdit(`
const r = await host.run(${JSON.stringify(wsl)}, ${JSON.stringify(`mkdir -p ${posix}`)});
return { status: r.status, stderr: r.stderr, stdout: r.stdout };
`);
  if (Number(setup.value.status) !== 0) {
    throw new Error(`WSL mkdir failed: ${(setup.value.stderr || setup.value.stdout || "").trim()}`);
  }
  try {
    return await fn({ posix, user, wsl });
  } finally {
    await runHostEdit(
      `await host.run(${JSON.stringify(wsl)}, ${JSON.stringify(`rm -rf ${posix}`)}); return 1;`,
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
  await withWslTempDir(async ({ posix, user, wsl }) => {
    const result = await runHostEdit(`
host.workspace.set({ on: ${JSON.stringify("wsl-ubuntu")}, user: ${JSON.stringify(user)}, cwd: ${JSON.stringify(posix)} });
await host.write("script.sh", "#!/bin/sh\\necho hi\\n");
const chmod = await host.run(${JSON.stringify(wsl)}, "chmod 755 script.sh && stat -c %a script.sh");
await host.replace("script.sh", "hi", "ok");
const afterReplace = await host.run(${JSON.stringify(wsl)}, "stat -c %a script.sh");
await host.write("script.sh", "#!/bin/sh\\necho ok\\n");
const afterWrite = await host.run(${JSON.stringify(wsl)}, "stat -c %a script.sh");
const patch = [
  "*** Begin Patch",
  "*** Update File: script.sh",
  "@@",
  "-echo ok",
  "+echo patched",
  "*** End Patch",
].join("\\n");
await host.patch(patch);
const afterPatch = await host.run(${JSON.stringify(wsl)}, "stat -c %a script.sh");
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
  await withWslTempDir(async ({ posix, user, wsl }) => {
    const result = await runHostEdit(`
host.workspace.set({ on: ${JSON.stringify("wsl-ubuntu")}, user: ${JSON.stringify(user)}, cwd: ${JSON.stringify(posix)} });
await host.write("target.txt", "secret\\n");
const link = await host.run(${JSON.stringify(wsl)}, "ln -s target.txt link.txt");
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
