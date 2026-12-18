import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { archivePathFor, openDocument, openLog } from "./store.mjs";

let dir = "";

test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-store-"));
});

test.afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  dir = "";
});

async function collect(iterable) {
  const items = [];
  for await (const item of iterable) items.push(item);
  return items;
}

test("a missing document reads as null and the first write stamps the version", () => {
  const doc = openDocument(path.join(dir, "nested", "doc.json"), { version: 2 });
  assert.equal(doc.read(), null);
  assert.equal(doc.exists(), false);
  const written = doc.update((current) => ({ ...(current ?? {}), count: 1 }));
  assert.deepEqual(written, { version: 2, count: 1 });
  assert.deepEqual(doc.read(), { version: 2, count: 1 });
  assert.equal(fs.readFileSync(doc.file, "utf8"), `${JSON.stringify({ version: 2, count: 1 }, null, 2)}\n`);
  assert.deepEqual(fs.readdirSync(path.dirname(doc.file)), ["doc.json"], "no temp files are left behind");
});

test("migrate upgrades old documents on read without writing until the next update", () => {
  const file = path.join(dir, "doc.json");
  const original = `${JSON.stringify({ projectId: "g-p-1" })}\n`;
  fs.writeFileSync(file, original);
  const seen = [];
  const doc = openDocument(file, {
    version: 3,
    migrate(old, from) {
      seen.push(from);
      const { projectId, ...rest } = old;
      return { ...rest, groupId: projectId };
    },
  });
  assert.deepEqual(doc.read(), { version: 3, groupId: "g-p-1" });
  assert.deepEqual(seen, [null]);
  assert.equal(fs.readFileSync(file, "utf8"), original, "reading never rewrites the file");

  doc.update((current) => ({ ...current, note: "x" }));
  assert.deepEqual(seen, [null, null], "update reads the still-old file through migrate");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { version: 3, groupId: "g-p-1", note: "x" });
  assert.deepEqual(doc.read(), { version: 3, groupId: "g-p-1", note: "x" });
  assert.deepEqual(seen, [null, null], "a current document is not migrated again");
});

test("migrate receives the stored version and a document without migrate is returned as stored", () => {
  const file = path.join(dir, "doc.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, a: 1 }));
  let from;
  assert.deepEqual(openDocument(file, { version: 2, migrate: (old, v) => { from = v; return old; } }).read(), { version: 2, a: 1 });
  assert.equal(from, 1);
  assert.deepEqual(openDocument(file, { version: 2 }).read(), { version: 1, a: 1 });
});

test("document reads surface malformed JSON and writes reject non-objects", () => {
  const file = path.join(dir, "doc.json");
  fs.writeFileSync(file, "{ nope");
  const doc = openDocument(file, { version: 1 });
  assert.throws(() => doc.read(), SyntaxError);
  assert.throws(() => doc.write([1]), TypeError);
  assert.throws(() => openDocument(file, { version: 0 }), TypeError);
});

test("create is exclusive and remove deletes the document", () => {
  const doc = openDocument(path.join(dir, "doc.json"), { version: 1 });
  assert.deepEqual(doc.create({ name: "a" }), { version: 1, name: "a" });
  assert.throws(() => doc.create({ name: "b" }), (error) => error.code === "EEXIST");
  assert.deepEqual(doc.read(), { version: 1, name: "a" });
  doc.remove();
  assert.equal(doc.exists(), false);
  doc.remove();
});

test("documents keep the requested file mode", { skip: process.platform === "win32" }, () => {
  const doc = openDocument(path.join(dir, "secret.json"), { version: 1, mode: 0o600 });
  doc.write({ token: "x" });
  assert.equal(fs.statSync(doc.file).mode & 0o777, 0o600);
  const created = openDocument(path.join(dir, "created.json"), { version: 1, mode: 0o600 });
  created.create({ token: "y" });
  assert.equal(fs.statSync(created.file).mode & 0o777, 0o600);
});

test("log appends are serialized and read back in order", async () => {
  const log = openLog(path.join(dir, "logs", "events.jsonl"));
  await Promise.all(Array.from({ length: 20 }, (_, i) => log.append({ i })));
  const again = openLog(log.file);
  await again.flush();
  assert.deepEqual((await log.read()).map((entry) => entry.i), Array.from({ length: 20 }, (_, i) => i));
  assert.deepEqual(log.readSync().map((entry) => entry.i), Array.from({ length: 20 }, (_, i) => i));
  assert.deepEqual((await collect(log.readBackward())).map((entry) => entry.i), Array.from({ length: 20 }, (_, i) => 19 - i));
});

test("a log without rotation never archives and a missing log reads empty", async () => {
  const log = openLog(path.join(dir, "missing", "events.jsonl"));
  assert.deepEqual(await log.read(), []);
  assert.deepEqual(log.readSync(), []);
  assert.deepEqual(await collect(log.readBackward()), []);
  assert.deepEqual(await log.archives(), []);
  for (let i = 0; i < 50; i += 1) log.appendSync({ i, pad: "x".repeat(100) });
  assert.deepEqual(await log.archives(), []);
});

test("rotation archives the live file and reads span archives in order", async () => {
  const file = path.join(dir, "history.jsonl");
  const log = openLog(file, { rotateBytes: 300 });
  for (let i = 0; i < 12; i += 1) {
    await log.append({ i, pad: "x".repeat(60) });
    // Archive names carry millisecond timestamps; keep rotations distinct.
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const archives = await log.archives();
  assert.ok(archives.length >= 2, "expected several archives");
  for (const archive of archives) assert.match(path.basename(archive), /^history-\d{8}T\d{9}Z\.jsonl$/);
  assert.ok(fs.statSync(file).size <= 300);
  const order = Array.from({ length: 12 }, (_, i) => i);
  assert.deepEqual((await log.read()).map((entry) => entry.i), order);
  assert.deepEqual(log.readSync().map((entry) => entry.i), order);
  assert.deepEqual((await collect(log.readBackward())).map((entry) => entry.i), order.toReversed());

  const liveOnly = await collect(log.readBackward({ archives: 0 }));
  const newestArchive = await collect(log.readBackward({ archives: 1 }));
  assert.ok(liveOnly.length > 0 && liveOnly.length < 12);
  assert.ok(newestArchive.length > liveOnly.length && newestArchive.length < 12);
});

test("appendSync rotates like append", async () => {
  const log = openLog(path.join(dir, "mail.jsonl"), { rotateBytes: 120 });
  for (let i = 0; i < 3; i += 1) {
    log.appendSync({ i, pad: "y".repeat(60) });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal((await log.archives()).length, 2);
  assert.deepEqual(log.readSync().map((entry) => entry.i), [0, 1, 2]);
});

test("reads skip malformed lines, honor lineFilter, and survive multibyte text across chunks", async () => {
  const file = path.join(dir, "events.jsonl");
  const big = "é".repeat(700_000);
  fs.writeFileSync(file, [
    JSON.stringify({ id: "a", text: big }),
    "{ broken",
    JSON.stringify({ id: "b" }),
    "",
    JSON.stringify({ id: "a", n: 2 }),
    "",
  ].join("\r\n"));
  const log = openLog(file);
  const backward = await collect(log.readBackward());
  assert.deepEqual(backward.map((entry) => entry.id), ["a", "b", "a"]);
  assert.equal(backward[2].text, big);
  const onlyA = await collect(log.readBackward({ lineFilter: (line) => line.includes('"id":"a"') }));
  assert.deepEqual(onlyA.map((entry) => entry.n ?? 1), [2, 1]);
  assert.deepEqual(log.readSync({ lineFilter: (line) => line.includes('"b"') }), [{ id: "b" }]);
});

test("unrelated files beside a log are not archives", async () => {
  const file = path.join(dir, "history.jsonl");
  fs.writeFileSync(path.join(dir, "history-old.jsonl"), "{}\n");
  fs.writeFileSync(path.join(dir, "history-20260101T000000Z.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "history-20260101T000000Z.jsonl"), `${JSON.stringify({ old: true })}\n`);
  const log = openLog(file);
  assert.deepEqual(await log.archives(), [path.join(dir, "history-20260101T000000Z.jsonl")]);
  assert.deepEqual(log.readSync(), [{ old: true }]);
});

test("a failed append rejects without blocking later appends", async () => {
  const blocker = path.join(dir, "not-a-dir");
  fs.writeFileSync(blocker, "");
  const broken = openLog(path.join(blocker, "events.jsonl"));
  await assert.rejects(broken.append({ i: 1 }));
  await broken.flush();
  const log = openLog(path.join(dir, "ok.jsonl"));
  await log.append({ i: 2 });
  assert.deepEqual(log.readSync(), [{ i: 2 }]);
});

test("rotations in the same millisecond get distinct archives in time order", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-store-archive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "log.jsonl");
  const at = new Date("2026-12-18T01:02:03.004Z");
  const first = archivePathFor(file, at);
  fs.writeFileSync(first, "{}\n");
  const second = archivePathFor(file, at);
  assert.notEqual(second, first);
  assert.ok(path.basename(second) > path.basename(first));
  fs.writeFileSync(second, "{}\n");
  const log = openLog(file);
  assert.deepEqual(await log.archives(), [first, second]);
});
