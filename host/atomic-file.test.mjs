import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { writeJsonAtomic, writeJsonAtomicSync } from "./atomic-file.mjs";

test("atomic JSON writes create parents, replace content and leave no temp files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-atomic-"));
  try {
    const file = path.join(dir, "nested", "state.json");
    writeJsonAtomicSync(file, { a: 1 });
    await writeJsonAtomic(file, { a: 2 });
    writeJsonAtomicSync(pathToFileURL(path.join(dir, "url.json")), [1]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2 });
    assert.equal(fs.readFileSync(file, "utf8"), '{\n  "a": 2\n}\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "url.json"), "utf8")), [1]);
    assert.deepEqual(fs.readdirSync(path.join(dir, "nested")), ["state.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed atomic write removes its temp file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-atomic-fail-"));
  try {
    const target = path.join(dir, "occupied");
    fs.mkdirSync(path.join(target, "child"), { recursive: true });
    assert.throws(() => writeJsonAtomicSync(target, { x: 1 }));
    assert.deepEqual(fs.readdirSync(dir), ["occupied"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
