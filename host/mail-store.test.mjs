import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendHostMail, readHostMailHistory } from "./mail-store.mjs";

let dir = "";
let previousStore;
let previousApplyLog;

test.beforeEach(() => {
  previousStore = process.env.HOST_MAIL_STORE_FILE;
  previousApplyLog = process.env.HOST_APPLY_LOG_FILE;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-mail-store-"));
  process.env.HOST_MAIL_STORE_FILE = path.join(dir, "mail.jsonl");
  process.env.HOST_APPLY_LOG_FILE = path.join(dir, "apply.jsonl");
});

test.afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  dir = "";
  if (previousStore === undefined) delete process.env.HOST_MAIL_STORE_FILE;
  else process.env.HOST_MAIL_STORE_FILE = previousStore;
  if (previousApplyLog === undefined) delete process.env.HOST_APPLY_LOG_FILE;
  else process.env.HOST_APPLY_LOG_FILE = previousApplyLog;
});

test("mail store backfills old apply mail and marks only actually truncated previews", () => {
  fs.writeFileSync(process.env.HOST_APPLY_LOG_FILE, [
    JSON.stringify({
      event: "host_apply",
      id: "htarget",
      mail: [
        { from: "hfull", text: { chars: 4, truncated: false, text: "full" } },
        { from: "hcut", text: { chars: 9000, truncated: true, text: "partial" } },
      ],
    }),
    JSON.stringify({ event: "README_FIRST", id: "htarget" }),
    "",
  ].join("\n"), "utf8");

  assert.deepEqual(readHostMailHistory("htarget", { offset: 0, limit: 10 }), [
    { from: "hfull", text: "full" },
    { from: "hcut", text: "partial", truncated: true },
  ]);
});

test("mail store backfill reads rotated apply-history archives oldest first", () => {
  const applyMail = (id, from, text) => JSON.stringify({
    event: "host_apply",
    id,
    mail: [{ from, text: { chars: text.length, truncated: false, text } }],
  });
  const archive = (stamp) => path.join(dir, `apply-${stamp}.jsonl`);
  fs.writeFileSync(archive("20260901T000000000Z"), `${applyMail("htarget", "hold", "oldest")}\n`, "utf8");
  fs.writeFileSync(archive("20260915T000000000Z"), `${applyMail("htarget", "hmid", "middle")}\n`, "utf8");
  fs.writeFileSync(process.env.HOST_APPLY_LOG_FILE, `${applyMail("htarget", "hnew", "newest")}\n`, "utf8");

  assert.deepEqual(readHostMailHistory("htarget", { offset: 0, limit: 10 }), [
    { from: "hold", text: "oldest" },
    { from: "hmid", text: "middle" },
    { from: "hnew", text: "newest" },
  ]);
});

test("new mail is stored exactly and does not acquire migration-only metadata", () => {
  appendHostMail({ from: "hsender", to: "htarget", text: "x".repeat(9001) });
  const result = readHostMailHistory("htarget", { offset: -1, limit: 1 });
  assert.deepEqual(result, [{ from: "hsender", text: "x".repeat(9001) }]);
  assert.equal("truncated" in result[0], false);
});

test("multi-mail history previews long messages while a single-result read returns full text", () => {
  appendHostMail({ from: "ha", to: "htarget", text: "a".repeat(9001) });
  appendHostMail({ from: "hb", to: "htarget", text: "short" });

  const list = readHostMailHistory("htarget", { offset: 0, limit: 10 });
  assert.deepEqual(list, [
    { from: "ha", text: "a".repeat(8000), truncated: true },
    { from: "hb", text: "short" },
  ]);

  const single = readHostMailHistory("htarget", { offset: 0, limit: 1 });
  assert.deepEqual(single, [{ from: "ha", text: "a".repeat(9001) }]);
});
