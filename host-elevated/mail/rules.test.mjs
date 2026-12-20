import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gmailQuery, matchesRule, normalizeRules, withRules } from "./rules.mjs";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "mail-rules-"));
const json = (status, body) => ({ status, json: async () => body });

const RULES = [
  { name: "音频/Steven Slate", from: ["News@StevenSlateAudio.com"], folder: "推送/音频/Steven Slate" },
  { name: "验证码", subject: ["verification code", "验证码"], folder: "验证码", markRead: false, expireDays: 30 },
];

test("normalizeRules fills defaults and rejects ambiguous rules", () => {
  const [merchant, codes] = normalizeRules(RULES);
  assert.deepEqual(merchant, { name: "音频/Steven Slate", from: ["news@stevenslateaudio.com"], folder: "推送/音频/Steven Slate", markRead: true, skipInbox: true });
  assert.equal(codes.expireDays, 30);
  assert.equal(codes.markRead, false);
  assert.throws(() => normalizeRules([{ name: "x", from: ["a"], subject: ["b"], folder: "f" }]), /exactly one/);
  assert.throws(() => normalizeRules([{ name: "x", from: ['a"b'], folder: "f" }]), /quotes/);
  assert.throws(() => normalizeRules([RULES[0], RULES[0]]), /used twice/);
});

test("gmailQuery and matchesRule describe the same mail", () => {
  const [merchant, codes] = normalizeRules(RULES);
  assert.equal(gmailQuery(merchant), "from:(news@stevenslateaudio.com)");
  assert.equal(gmailQuery(codes), 'subject:("verification code" OR 验证码)');
  assert.ok(matchesRule(merchant, { from: { emailAddress: { address: "NEWS@stevenslateaudio.com" } } }));
  assert.ok(matchesRule(codes, { subject: "您的验证码是 1234" }));
  assert.ok(!matchesRule(codes, { subject: "Promo code inside" }));
});

function gmailFake(existing = []) {
  const calls = [];
  const labels = [{ id: "L1", name: "推送" }];
  const filters = [...existing];
  const fetchImpl = async (url, init) => {
    const route = url.replace("https://gmail.googleapis.com/gmail/v1/users/me/", "");
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push([init.method, route, body]);
    if (route === "labels" && init.method === "GET") return json(200, { labels });
    if (route === "labels") { const label = { id: `L${labels.length + 1}`, name: body.name }; labels.push(label); return json(200, label); }
    if (route === "settings/filters" && init.method === "GET") return json(200, { filter: filters });
    if (route === "settings/filters") { const f = { id: `F${filters.length + 1}`, ...body }; filters.push(f); return json(200, f); }
    if (init.method === "DELETE") { filters.splice(filters.findIndex((f) => route.endsWith(f.id)), 1); return { status: 204, json: async () => null }; }
    return json(404, {});
  };
  return { calls, labels, filters, fetchImpl };
}

const gmailConnection = { account: "g", provider: "gmail", api: "imap", canManageRules: true, credentials: async () => ({ accessToken: "t" }) };

test("syncRules creates Gmail labels and filters once, and replaces only its own filters", async () => {
  const cacheDir = tempDir();
  const fake = gmailFake([{ id: "MINE", criteria: { query: "from:someone" }, action: { addLabelIds: ["X"] } }]);
  const mail = withRules({}, { connection: gmailConnection, cacheDir, fetchImpl: fake.fetchImpl });
  mail.setRules(RULES);
  const first = await mail.syncRules();
  assert.deepEqual(first.created, ["音频/Steven Slate", "验证码"]);
  assert.deepEqual(first.labelsCreated, ["推送/音频", "推送/音频/Steven Slate", "验证码"]);
  const merchant = fake.filters.find((f) => f.criteria.query.startsWith("from:(news"));
  assert.deepEqual(merchant.action, { addLabelIds: ["L3"], removeLabelIds: ["INBOX", "UNREAD"] });
  assert.deepEqual(fake.filters.find((f) => f.criteria.query.startsWith("subject:")).action.removeLabelIds, ["INBOX"]);

  const second = await mail.syncRules();
  assert.deepEqual(second.kept, ["音频/Steven Slate", "验证码"]);
  assert.equal(second.created.length, 0);

  mail.setRules([RULES[1]]);
  const third = await mail.syncRules();
  assert.equal(third.deleted, 1);
  assert.deepEqual(fake.filters.map((f) => f.id), ["MINE", "F3"]);
  assert.ok(mail.rules().synced);
});

test("syncRules refuses accounts signed in without the rules scope", async () => {
  const mail = withRules({}, { connection: { ...gmailConnection, canManageRules: false }, cacheDir: tempDir() });
  await assert.rejects(mail.syncRules(), { code: "MAIL_RULES_NOT_GRANTED" });
});

function stubCap(record) {
  const op = (action) => async (selection, ...rest) => {
    record.push([action, selection, ...rest]);
    return { action, op: `op-${record.length}`, mailbox: rest.at(-1)?.mailbox, complete: true, count: 1, pending: 0 };
  };
  return {
    mailboxes: async () => ({ mailboxes: [{ path: "[Gmail]/All Mail", specialUse: "\\All" }] }),
    label: op("label"), markRead: op("markRead"), archive: op("archive"), move: op("move"), trash: op("trash"),
    createMailbox: async (p) => { record.push(["createMailbox", p]); return { created: true }; },
  };
}

test("applyRules on Gmail labels All Mail, marks read and archives the inbox", async () => {
  const calls = [];
  const mail = withRules(stubCap(calls), { connection: gmailConnection, cacheDir: tempDir() });
  mail.setRules(RULES);
  const result = await mail.applyRules();
  assert.equal(result.complete, true);
  assert.deepEqual(calls.map(([a, s]) => [a, s.query.gmraw, s.query.seen]), [
    ["label", '(from:(news@stevenslateaudio.com)) -label:"推送/音频/Steven Slate"', undefined],
    ["markRead", "from:(news@stevenslateaudio.com)", false],
    ["archive", "from:(news@stevenslateaudio.com)", undefined],
    ["label", '(subject:("verification code" OR 验证码)) -label:"验证码"', undefined],
    ["archive", 'subject:("verification code" OR 验证码)', undefined],
  ]);
  assert.equal(calls[0][3].mailbox, "[Gmail]/All Mail");
  assert.equal(calls[2][2].mailbox, "INBOX");
});

test("applyRules explains a spent budget even when the reported step completed", async (t) => {
  const calls = [];
  const cap = stubCap(calls);
  const label = cap.label;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-18T00:00:00Z") });
  cap.label = async (...args) => {
    const report = await label(...args);
    t.mock.timers.tick(1_500);
    return report;
  };
  const mail = withRules(cap, { connection: gmailConnection, cacheDir: tempDir() });
  mail.setRules(RULES);
  const result = await mail.applyRules({ seconds: 4 });
  assert.equal(result.complete, false);
  assert.equal(result.reason, "budget_exhausted");
  assert.deepEqual(result.results.map(step => step.complete), [true]);
  assert.deepEqual(calls.map(([action]) => action), ["label"]);
});

test("expire trashes messages older than expireDays from the rule folder", async () => {
  const calls = [];
  const now = () => Date.parse("2026-11-18T00:00:00Z");
  const mail = withRules(stubCap(calls), { connection: gmailConnection, cacheDir: tempDir(), now });
  mail.setRules(RULES);
  const result = await mail.expire();
  assert.equal(result.results.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["trash", { query: { before: "2026-10-19T00:00:00.000Z" } }]);
  assert.equal(calls[0][2].mailbox, "验证码");
});

test("expire rejects a dry run before sending any write to the mailbox", async () => {
  const calls = [];
  const mail = withRules(stubCap(calls), { connection: gmailConnection, cacheDir: tempDir() });
  mail.setRules(RULES);
  await assert.rejects(mail.expire({ dryRun: true }), { code: "MAIL_DRY_RUN_UNSUPPORTED" });
  assert.deepEqual(calls, []);
  const result = await mail.expire({ dryRun: false });
  assert.equal(result.complete, true);
  assert.deepEqual(calls.map(([action]) => action), ["trash"]);
});

test("expire skips a rule folder that does not exist yet", async () => {
  const cap = { trash: async () => { throw Object.assign(new Error("no such mailbox"), { code: "MAIL_MAILBOX_OPEN_FAILED" }); } };
  const mail = withRules(cap, { connection: gmailConnection, cacheDir: tempDir() });
  mail.setRules(RULES);
  assert.deepEqual(await mail.expire(), { action: "expire", complete: true, results: [] });
});

test("Outlook rules: sync writes Host inbox rules after the account's own, apply classifies one scan", async () => {
  const requests = [];
  const folders = [
    { id: "INBOX-ID", displayName: "Inbox", childFolderCount: 0, totalItemCount: 3 },
    { id: "CODES-ID", displayName: "验证码", childFolderCount: 0 },
    { id: "M-ID", displayName: "Market", childFolderCount: 1 },
  ];
  const fetchImpl = async (url, init) => {
    const route = url.replace("https://graph.microsoft.com/v1.0", "");
    requests.push([init.method, route, init.body ? JSON.parse(init.body) : null]);
    if (route.startsWith("/me/mailFolders?")) return json(200, { value: folders });
    if (route.startsWith("/me/mailFolders/M-ID/childFolders")) return json(200, { value: [{ id: "A-ID", displayName: "音频", childFolderCount: 1 }] });
    if (route.startsWith("/me/mailFolders/A-ID/childFolders")) return json(200, { value: [{ id: "SS-ID", displayName: "Steven Slate", childFolderCount: 0 }] });
    if (route === "/$batch") {
      const { requests: items } = JSON.parse(init.body);
      return json(200, { responses: items.map((item) => (item.url.includes("inbox") ? { id: item.id, status: 200, body: { id: "INBOX-ID" } } : { id: item.id, status: 404, body: {} })) });
    }
    if (route === "/me/mailFolders/inbox/messageRules" && init.method === "GET")
      return json(200, { value: [{ id: "R0", displayName: "Mine", sequence: 4 }, { id: "R9", displayName: "Host: old", sequence: 9 }] });
    if (route.startsWith("/me/mailFolders/INBOX-ID/messages"))
      return json(200, { value: [
        { id: "m1", from: { emailAddress: { address: "news@stevenslateaudio.com" } }, subject: "Sale", isRead: false },
        { id: "m2", from: { emailAddress: { address: "a@b.c" } }, subject: "Your verification code", isRead: false },
        { id: "m3", from: { emailAddress: { address: "friend@x.y" } }, subject: "hi", isRead: false },
      ] });
    return json(init.method === "DELETE" ? 204 : 200, { id: "new" });
  };
  const calls = [];
  const connection = { account: "o", provider: "outlook", api: "graph", canManageRules: true, credentials: async () => ({ accessToken: "t" }) };
  const mail = withRules(stubCap(calls), { connection, cacheDir: tempDir(), fetchImpl });
  mail.setRules([{ ...RULES[0], folder: "Market/音频/Steven Slate" }, RULES[1]]);

  const synced = await mail.syncRules();
  assert.deepEqual(synced.created, ["音频/Steven Slate", "验证码"]);
  assert.equal(synced.deleted, 1);
  const posted = requests.filter(([m, r]) => m === "POST" && r === "/me/mailFolders/inbox/messageRules").map(([, , b]) => b);
  assert.deepEqual(posted[0], {
    displayName: "Host: 音频/Steven Slate", sequence: 5, isEnabled: true,
    conditions: { senderContains: ["news@stevenslateaudio.com"] },
    actions: { moveToFolder: "SS-ID", markAsRead: true, stopProcessingRules: true },
  });
  assert.deepEqual(posted[1].actions, { moveToFolder: "CODES-ID", stopProcessingRules: true });
  assert.ok(requests.some(([m, r]) => m === "DELETE" && r.endsWith("/R9")));

  calls.length = 0;
  const applied = await mail.applyRules();
  assert.equal(applied.complete, true);
  assert.deepEqual(calls.map(([a, ids, target]) => [a, ids, typeof target === "string" ? target : target?.mailbox]), [
    ["createMailbox", "Market/音频/Steven Slate", undefined],
    ["createMailbox", "验证码", undefined],
    ["markRead", ["m1"], "Inbox"],
    ["move", ["m1"], "Market/音频/Steven Slate"],
    ["move", ["m2"], "验证码"],
  ]);
});

test("Outlook applyRules continues a saved plan instead of scanning the inbox again", async () => {
  let scans = 0;
  const fetchImpl = async (url, init) => {
    const route = url.replace("https://graph.microsoft.com/v1.0", "");
    if (route.startsWith("/me/mailFolders?")) return json(200, { value: [{ id: "INBOX-ID", displayName: "Inbox", childFolderCount: 0 }, { id: "C-ID", displayName: "验证码", childFolderCount: 0 }] });
    if (route === "/$batch") {
      const { requests: items } = JSON.parse(init.body);
      return json(200, { responses: items.map((item) => (item.url.includes("inbox") ? { id: item.id, status: 200, body: { id: "INBOX-ID" } } : { id: item.id, status: 404, body: {} })) });
    }
    if (route.startsWith("/me/mailFolders/INBOX-ID/messages")) {
      scans += 1;
      return json(200, { value: [{ id: "m2", from: { emailAddress: { address: "a@b.c" } }, subject: "Your verification code", isRead: false }] });
    }
    return json(404, {});
  };
  const calls = [];
  let finished = false;
  const cap = {
    createMailbox: async () => ({ created: false }),
    move: async (ids, target, opts) => { calls.push(["move", ids, target]); return { action: "move", op: "op-1", mailbox: opts.mailbox, complete: false, count: 0, pending: 1 }; },
    resume: async (op) => { calls.push(["resume", op]); finished = true; return { action: "move", op, complete: true, count: 1, pending: 0 }; },
  };
  const connection = { account: "o", provider: "outlook", api: "graph", canManageRules: true, credentials: async () => ({ accessToken: "t" }) };
  const cacheDir = tempDir();
  const mail = withRules(cap, { connection, cacheDir, fetchImpl });
  mail.setRules([RULES[1]]);
  const partial = await mail.applyRules();
  assert.equal(partial.complete, false);
  assert.equal(partial.reason, "step_incomplete");
  // A new instance (the next Host call) reads the saved plan.
  const again = withRules(cap, { connection, cacheDir, fetchImpl });
  assert.equal((await again.applyRules()).complete, true);
  assert.equal(scans, 1);
  assert.deepEqual(calls, [["move", ["m2"], "验证码"], ["resume", "op-1"]]);
  assert.ok(finished);
  // Once complete, the plan is dropped and the next call scans afresh.
  cap.move = async () => { throw Object.assign(new Error("interrupted"), { details: { op: "op-2" } }); };
  const interrupted = withRules(cap, { connection, cacheDir, fetchImpl });
  await assert.rejects(interrupted.applyRules(), /interrupted/);
  assert.equal((await interrupted.applyRules()).complete, true);
  assert.deepEqual(calls.at(-1), ["resume", "op-2"]);
  assert.equal(scans, 2);
});

test("invalid rule and bulk options never change the saved list or touch mail", async () => {
  const calls = [];
  const mail = withRules(stubCap(calls), { connection: gmailConnection, cacheDir: tempDir() });
  mail.setRules(RULES);
  const before = mail.rules();
  assert.throws(() => mail.setRules([{ ...RULES[0], skipInBox: false }]), /skipInBox/);
  assert.deepEqual(mail.rules(), before);
  await assert.rejects(mail.applyRules({ limit: 5 }), /applyRules.limit/);
  await assert.rejects(mail.applyRules({ dryRun: true }), /applyRules.dryRun/);
  await assert.rejects(mail.applyRules({ mailboxes: ["INBOX", ""] }), /mailbox/);
  await assert.rejects(mail.expire({ mailboxes: ["INBOX"] }), /expire.mailboxes/);
  await assert.rejects(mail.syncRules({ dryRun: true }), /takes no arguments/);
  assert.deepEqual(calls, []);
});

test("Gmail explicit sources constrain every step and only INBOX permits archive", async () => {
  const calls = [];
  const mail = withRules(stubCap(calls), { connection: gmailConnection, cacheDir: tempDir() });
  mail.setRules([RULES[0]]);
  await mail.applyRules({ mailboxes: ["News", "Other"] });
  assert.deepEqual(calls.map(c => [c[0], c.at(-1).mailbox]), [
    ["label", "News"], ["markRead", "News"], ["label", "Other"], ["markRead", "Other"],
  ]);
  calls.length = 0;
  await mail.applyRules({ mailboxes: ["INBOX"] });
  assert.deepEqual(calls.map(c => c[0]), ["label", "markRead", "archive"]);
  calls.length = 0;
  mail.setRules([{ ...RULES[0], skipInbox: false }]);
  await mail.applyRules({ mailboxes: ["INBOX"] });
  assert.deepEqual(calls.map(c => c[0]), ["label", "markRead"]);
});

test("execution-backed rule steps run without an implicit slice and observe cancellation", async (t) => {
  const calls = [];
  const cap = stubCap(calls);
  const controller = new AbortController();
  const execution = { signal: controller.signal, progress() {} };
  const background = { execution: { current: () => execution } };
  const label = cap.label;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-18T00:00:00Z") });
  cap.label = async (...args) => {
    t.mock.timers.tick(360_000);
    return label(...args);
  };
  const mail = withRules(cap, { connection: gmailConnection, cacheDir: tempDir(), background });
  mail.setRules([RULES[0]]);
  assert.equal((await mail.applyRules()).complete, true);
  assert.deepEqual(calls.map(c => c[0]), ["label", "markRead", "archive"]);
  assert.ok(calls.every(c => c.at(-1).seconds === undefined));
  controller.abort();
  await assert.rejects(mail.applyRules(), { name: "AbortError" });
  assert.equal(calls.length, 3);
});
