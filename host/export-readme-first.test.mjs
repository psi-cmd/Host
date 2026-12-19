import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const hostDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(hostDir, "..");
const script = path.join(hostDir, "export-readme-first.mjs");

test("Host README_FIRST export writes the effective manual to stdout or a file", (t) => {
  const stdoutRun = spawnSync(process.execPath, [script], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  assert.equal(stdoutRun.status, 0, stdoutRun.stderr);
  assert.match(stdoutRun.stdout, /^# Host console/m);
  assert.doesNotMatch(stdoutRun.stdout, /\{\{elevated_catalog\}\}/);
  assert.doesNotMatch(stdoutRun.stdout, /^Host flow id:/m);
  assert.equal(stdoutRun.stderr, `Host README_FIRST: ${stdoutRun.stdout.split("\n").length - 1} lines, ${stdoutRun.stdout.length} characters\n`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-readme-export-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "README_FIRST.md");
  const fileRun = spawnSync(process.execPath, [script, target], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  assert.equal(fileRun.status, 0, fileRun.stderr);
  assert.equal(fileRun.stdout, "");
  assert.equal(fs.readFileSync(target, "utf8"), stdoutRun.stdout);
});
