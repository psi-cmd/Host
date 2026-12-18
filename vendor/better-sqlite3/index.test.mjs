import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import Database from "better-sqlite3";
import { getPossiblePairs, sampleWebGL } from "camoufox-js/dist/webgl/sample.js";

test("better-sqlite3 resolves to the node:sqlite stand-in", () => {
  const require = createRequire(import.meta.url);
  assert.match(require.resolve("better-sqlite3").replace(/\\/g, "/"), /\/vendor\/better-sqlite3\/index\.mjs$/);
});

test("the stand-in covers prepare, all, get, run, exec and close", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (a INTEGER, b TEXT)");
  assert.equal(db.prepare("INSERT INTO t VALUES (?, ?)").run(1, "x").changes, 1);
  assert.deepEqual({ ...db.prepare("SELECT a, b FROM t WHERE a = ?").get(1) }, { a: 1, b: "x" });
  assert.equal(db.prepare("SELECT * FROM t").all().length, 1);
  db.close();
  assert.equal(db.open, false);
});

// Camoufox reads its WebGL fingerprint database through better-sqlite3. If a
// camoufox-js upgrade starts calling something the stand-in lacks, this fails.
test("camoufox-js samples WebGL fingerprints through the stand-in", async () => {
  const pairs = await getPossiblePairs();
  assert.ok(pairs.win?.length > 0);
  const sample = await sampleWebGL("win");
  assert.equal(typeof sample, "object");
  assert.ok(Object.keys(sample).length > 0);
});
