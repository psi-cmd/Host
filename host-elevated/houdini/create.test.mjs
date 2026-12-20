import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import create from "./create.mjs";

const connected = [{ on: "houdini-py", connected: true, language: "python" }];

test("a missing Houdini installation gives an actionable error", async (t) => {
  const old = process.env.ProgramFiles;
  t.after(() => { if (old === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = old; });
  process.env.ProgramFiles = fileURLToPath(new URL("./missing-programs", import.meta.url));
  const houdini = create({ host: { profiles: { list: () => [] } }, cacheDir: os.tmpdir() });
  await assert.rejects(houdini.open(), { code: "HOUDINI_EXE_MISSING", message: /exe: absolutePath.*docs\/setup\/capabilities\.md/ });
});

test("open reuses a connected houdini-py profile and registers the image serializers once", async () => {
  const runs = [];
  const host = { profiles: { list: () => connected }, run: async (opts, source) => { runs.push([opts.on, source]); return { status: 0, value: 1 }; } };
  const houdini = create({ host }, { exe: "nonexistent-houdini.exe" });
  assert.equal(await houdini.open(), "houdini-py");
  assert.equal(await houdini.open(), "houdini-py");
  assert.equal(runs.length, 1);
  assert.equal(runs[0][0], "houdini-py");
  assert.match(runs[0][1], /register_serializer\(hou\.SceneViewer/);
});

test("a launched process that exits before connecting reports HOUDINI_EXITED", async (t) => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-houdini-test-"));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  // Node treats the "waitforui" argument as a missing script and exits with code 1.
  const houdini = create({ host: { profiles: { list: () => [] } }, cacheDir }, { exe: process.execPath });
  await assert.rejects(houdini.open(), { code: "HOUDINI_EXITED", details: { code: 1, signal: null } });
  assert.match(await fs.readFile(path.join(cacheDir, "host_houdini.py"), "utf8"), /exec\.py\?profile=houdini-py/);
});

test("startup script fetches the HostLink bootstrap with the local token", () => {
  const source = create({ host: {} }).startupSource();
  assert.match(source, /\/host-link\/exec\.py\?profile=houdini-py/);
  assert.match(source, /"Authorization":"Bearer "\+open\(/);
  assert.match(source, /hdefereval\.executeDeferred\(callback\)/);
});

test("viewport validates its size before touching Houdini", async () => {
  const host = { profiles: { list: () => connected }, run: async () => { throw new Error("must not run"); } };
  const houdini = create({ host });
  for (const size of [{ width: 0 }, { width: 1.5 }, { width: 4000, height: 4000 }]) {
    await assert.rejects(houdini.viewport(size), /Invalid dimensions/);
  }
  await assert.rejects(create({ host: { profiles: { list: () => [] } } }).viewport(), /Open Houdini first/);
});
