import assert from "node:assert/strict";
import test from "node:test";
import { simpleParser } from "mailparser";
import { createMailCapability } from "./runtime.mjs";
import { parseUidSet } from "./operations.mjs";

const SECRETS = { MAIL_IMAP_HOST: "imap.example.test", MAIL_IMAP_USER: "user@example.test", MAIL_IMAP_PASS: "app-pass" };

function rawMessage({ from, subject, body, listUnsubscribe }) {
  return Buffer.from([
    `From: ${from}`,
    "To: user@example.test",
    `Subject: ${subject}`,
    "Date: Mon, 02 Nov 2026 10:00:00 +0000",
    "Message-ID: <m@example.test>",
    ...(listUnsubscribe ? ["List-Id: Weekly <weekly.example.test>", `List-Unsubscribe: ${listUnsubscribe}`] : []),
    "",
    body,
  ].join("\r\n"));
}

function message(uid, { from = "a@example.test", subject = `s${uid}`, seen = false, labels = [], listUnsubscribe, threadId } = {}) {
  return {
    uid,
    ...(threadId ? { threadId } : {}),
    flags: new Set(seen ? ["\\Seen"] : []),
    labels: new Set(labels),
    internalDate: new Date(Date.UTC(2026, 10, uid)),
    size: 100 + uid,
    envelope: { from: [{ name: null, address: from }], to: [{ name: null, address: "user@example.test" }], subject, messageId: `<${uid}@x>` },
    source: rawMessage({ from, subject, body: `body ${uid}`, listUnsubscribe }),
  };
}

function uidsOf(range) {
  return parseUidSet(String(range), 1e6);
}

function fakeServer({ gmail = false, specials = {}, boxes = {}, connectError, moveFailsAfter = null } = {}) {
  const state = { writes: [], locks: [], boxes: {} };
  for (const [name, { uidValidity = 1, messages = [] }] of Object.entries(boxes)) {
    state.boxes[name] = { uidValidity: BigInt(uidValidity), next: Math.max(0, ...messages.map((m) => m.uid)) + 1, messages: new Map(messages.map((m) => [m.uid, m])) };
  }
  const box = (name) => state.boxes[name] ??= { uidValidity: 9n, next: 1, messages: new Map() };
  const matches = (m, q) => (q.all || Object.keys(q).length === 0) ||
    ((q.from === undefined || m.envelope.from[0].address.includes(q.from)) &&
     (q.seen === undefined || m.flags.has("\\Seen") === q.seen) &&
     (q.text === undefined || m.envelope.subject.includes(q.text)) &&
     (q.threadId === undefined || m.threadId === q.threadId));
  const client = {
    usable: true,
    capabilities: new Map(gmail ? [["X-GM-EXT-1", true]] : []),
    mailbox: null,
    on() {},
    close() { this.usable = false; },
    async logout() { this.usable = false; },
    async connect() { if (connectError) throw connectError; },
    async getMailboxLock(name, { readOnly }) {
      if (!state.boxes[name]) throw new Error("Mailbox doesn't exist");
      state.locks.push({ name, readOnly });
      client.mailbox = { path: name, uidValidity: state.boxes[name].uidValidity };
      return { release() { client.mailbox = null; } };
    },
    async list() {
      return Object.keys(state.boxes).map((p) => ({
        path: p, name: p.split("/").pop(), specialUse: specials[p], subscribed: true,
        status: { messages: state.boxes[p].messages.size, unseen: [...state.boxes[p].messages.values()].filter((m) => !m.flags.has("\\Seen")).length },
      }));
    },
    async search(query) {
      return [...box(client.mailbox.path).messages.values()].filter((m) => matches(m, query)).map((m) => m.uid);
    },
    async *fetch(range) {
      const current = box(client.mailbox.path);
      for (const uid of uidsOf(range)) if (current.messages.has(uid)) yield current.messages.get(uid);
    },
    async fetchOne(uid) {
      return box(client.mailbox.path).messages.get(Number(uid)) || false;
    },
    async messageMove(range, destination, opts) { return transfer("move", range, destination, opts); },
    async messageCopy(range, destination, opts) { return transfer("copy", range, destination, opts); },
    async messageFlagsAdd(range, flags, opts) {
      state.writes.push({ op: "flagsAdd", range, flags, opts });
      for (const uid of uidsOf(range)) {
        const m = box(client.mailbox.path).messages.get(uid);
        for (const flag of flags) (opts.useLabels ? m.labels : m.flags).add(flag);
      }
      return true;
    },
    async messageFlagsRemove(range, flags, opts) {
      state.writes.push({ op: "flagsRemove", range, flags, opts });
      for (const uid of uidsOf(range)) {
        const m = box(client.mailbox.path).messages.get(uid);
        for (const flag of flags) (opts.useLabels ? m.labels : m.flags).delete(flag);
      }
      return true;
    },
    async append(name, raw, flags) {
      state.writes.push({ op: "append", name, raw: raw.toString(), flags });
      const target = box(name);
      const uid = target.next++;
      target.messages.set(uid, { uid, flags: new Set(flags), labels: new Set(), source: Buffer.from(raw), envelope: { from: [], to: [], subject: "" } });
      return { destination: name, uid, uidValidity: target.uidValidity };
    },
    async mailboxDelete(name) {
      state.writes.push({ op: "delete", name });
      delete state.boxes[name];
      return { path: name };
    },
    async mailboxCreate(name) {
      state.writes.push({ op: "create", name });
      box(name);
      return { path: name, created: true };
    },
  };
  function transfer(op, range, destination, opts) {
    state.writes.push({ op, range, destination, opts });
    const source = box(client.mailbox.path);
    const target = box(destination);
    const uidMap = new Map();
    for (const uid of uidsOf(range)) {
      const m = source.messages.get(uid);
      const next = target.next++;
      target.messages.set(next, { ...m, uid: next });
      if (op === "move") source.messages.delete(uid);
      uidMap.set(uid, next);
    }
    if (op === "move" && moveFailsAfter && moveFailsAfter(uidMap.size)) return false;
    return { path: client.mailbox.path, destination, uidValidity: target.uidValidity, uidMap };
  }
  return { client, state };
}

function setup(serverOptions, extra = {}) {
  const server = fakeServer(serverOptions);
  const made = [];
  const mail = createMailCapability({
    secrets: SECRETS,
    env: {},
    parse: simpleParser,
    makeClient: async (options) => { made.push(options); return server.client; },
    ...extra,
  });
  return { mail, server, made };
}

const gmailBoxes = () => ({
  gmail: true,
  specials: { INBOX: "\\Inbox", "[Gmail]/All Mail": "\\All", "[Gmail]/Trash": "\\Trash" },
  boxes: {
    INBOX: { uidValidity: 5, messages: [message(1), message(2, { from: "news@shop.test" }), message(3, { from: "news@shop.test", seen: true })] },
    "[Gmail]/All Mail": { uidValidity: 6 },
    "[Gmail]/Trash": { uidValidity: 7 },
  },
});

test("status needs no connection and config errors are coded", async () => {
  const mail = createMailCapability({ secrets: {}, env: {}, makeClient: async () => assert.fail("no connect"), parse: simpleParser });
  assert.deepEqual(mail.status(), { configured: false, account: null, provider: null, accounts: [], connected: false, host: null, port: null, secure: null, gmail: null, canSend: false });
  await assert.rejects(mail.search("x"), { code: "MAIL_CONFIG_REQUIRED" });
});

test("search is read-only, newest first, paginated, and reports uidValidity", async () => {
  const { mail, server, made } = setup(gmailBoxes());
  const page = await mail.search({}, { limit: 2 });
  assert.equal(made[0].auth.user, "user@example.test");
  assert.deepEqual(page.messages.map((m) => m.uid), [3, 2]);
  assert.equal(page.total, 3);
  assert.equal(page.uidValidity, "5");
  assert.equal(page.messages[0].from[0].address, "news@shop.test");
  assert.deepEqual(server.state.locks, [{ name: "INBOX", readOnly: true }]);
  const rest = await mail.search({}, { limit: 2, offset: 2 });
  assert.deepEqual(rest.messages.map((m) => m.uid), [1]);
  assert.equal(mail.status().gmail, true);
});

test("unknown query keys are rejected", async () => {
  const { mail } = setup(gmailBoxes());
  await assert.rejects(mail.search({ form: "typo" }), /query\.form is not a supported search key/);
  await assert.rejects(mail.archive({ query: { sender: "x" } }), /query\.sender/);
});

test("archive moves every match to Gmail All Mail by default, and undo(op) moves them back", async () => {
  const { mail, server } = setup(gmailBoxes());
  const done = await mail.archive({ query: { from: "news@" } });
  assert.equal(done.target, "[Gmail]/All Mail");
  assert.equal(done.complete, true);
  assert.equal(done.uids, "2:3");
  assert.equal(done.targetUids, "1:2");
  assert.match(done.op, /^op-/);
  assert.equal(server.state.locks.at(-1).readOnly, false);
  assert.deepEqual(server.state.writes, [{ op: "move", range: "2:3", destination: "[Gmail]/All Mail", opts: { uid: true } }]);
  assert.deepEqual([...server.state.boxes.INBOX.messages.keys()], [1]);
  const back = await mail.undo(done.op);
  assert.equal(back.action, "undo");
  assert.equal(back.undoOf, done.op);
  assert.equal(back.mailbox, "[Gmail]/All Mail");
  assert.equal(back.target, "INBOX");
  assert.equal(back.count, 2);
  assert.equal(server.state.boxes.INBOX.messages.size, 3);
});

test("limit takes the newest matches and reports notSelected; UID set strings are selections", async () => {
  const { mail, server } = setup(gmailBoxes());
  const done = await mail.trash({ query: {}, limit: 1 });
  assert.equal(done.uids, "3");
  assert.equal(done.notSelected, 2);
  assert.equal(done.target, "[Gmail]/Trash");
  const rest = await mail.trash("1:2");
  assert.equal(rest.uids, "1:2");
  assert.equal(server.state.boxes.INBOX.messages.size, 0);
});

test("explicit UIDs: uidValidity is checked when given, missing UIDs are skipped", async () => {
  const { mail, server } = setup(gmailBoxes());
  await assert.rejects(mail.move([1], "Receipts", { uidValidity: "4" }), { code: "MAIL_UIDVALIDITY_CHANGED" });
  await assert.rejects(mail.move([1], "INBOX"), { code: "MAIL_SAME_MAILBOX" });
  assert.deepEqual(server.state.writes, []);
  assert.deepEqual(await mail.createMailbox("Receipts"), { action: "createMailbox", path: "Receipts", created: true });
  assert.equal((await mail.createMailbox("Receipts")).created, false);
  const done = await mail.copy([1, 99], "Receipts", { uidValidity: "5" });
  assert.equal(done.uids, "1");
  assert.equal(done.missing, "99");
  assert.equal(server.state.writes.at(-1).range, "1");
  assert.equal(server.state.boxes.INBOX.messages.size, 3);
  await assert.rejects(mail.undo(done.op), { code: "MAIL_UNDO_UNSUPPORTED" });
  const none = await mail.markRead([99]);
  assert.equal(none.count, 0);
  assert.equal(server.state.writes.at(-1).op, "copy");
});

test("flags: markRead, star and setFlags; \\Deleted is refused", async () => {
  const { mail, server } = setup(gmailBoxes());
  await mail.markRead([1, 2]);
  assert.ok(server.state.boxes.INBOX.messages.get(1).flags.has("\\Seen"));
  await mail.star({ query: { seen: true }, limit: 10 });
  assert.ok(server.state.boxes.INBOX.messages.get(3).flags.has("\\Flagged"));
  await mail.markUnread([2]);
  assert.ok(!server.state.boxes.INBOX.messages.get(2).flags.has("\\Seen"));
  assert.throws(() => mail.setFlags([1], { add: ["\\Deleted"] }), { code: "MAIL_FLAG_FORBIDDEN" });
  assert.throws(() => mail.setFlags([1], {}), /needs add or remove/);
});

test("labels use Gmail X-GM-LABELS and are refused elsewhere", async () => {
  const { mail, server } = setup(gmailBoxes());
  const done = await mail.label([2], { add: ["Shopping/Old Deals"] });
  assert.deepEqual(done.add, ["Shopping/Old Deals"]);
  assert.deepEqual(server.state.writes.at(-1).opts, { uid: true, useLabels: true });
  assert.ok(server.state.boxes.INBOX.messages.get(2).labels.has("Shopping/Old Deals"));

  const plain = setup({ boxes: { INBOX: { messages: [message(1)] } } });
  await assert.rejects(plain.mail.label([1], { add: ["x"] }), { code: "MAIL_LABELS_UNSUPPORTED" });
  await assert.rejects(plain.mail.archive([1]), { code: "MAIL_SPECIAL_MAILBOX_MISSING" });
  assert.deepEqual(plain.server.state.writes, []);
});

test("get parses the message from a read-only mailbox and exposes list headers", async () => {
  const { mail, server } = setup({
    boxes: { INBOX: { uidValidity: 3, messages: [message(4, { from: "w@weekly.test", subject: "Weekly", listUnsubscribe: "<https://weekly.test/u>, <mailto:u@weekly.test>" })] } },
  });
  const got = await mail.get(4, { maxChars: 4 });
  assert.equal(got.subject, "Weekly");
  assert.equal(got.from[0].address, "w@weekly.test");
  assert.equal(got.listUnsubscribe, "<https://weekly.test/u>, <mailto:u@weekly.test>");
  assert.equal(got.listId, "Weekly <weekly.example.test>");
  assert.equal(got.text, "body");
  assert.equal(got.textTruncated, true);
  assert.equal(got.uidValidity, "3");
  assert.deepEqual(server.state.locks, [{ name: "INBOX", readOnly: true }]);
  await assert.rejects(mail.get(5), { code: "MAIL_MESSAGE_NOT_FOUND" });
  await assert.rejects(mail.search("x", { mailbox: "Nope" }), { code: "MAIL_MAILBOX_OPEN_FAILED" });
});

test("mailboxes lists special use and counts", async () => {
  const { mail } = setup(gmailBoxes());
  const { mailboxes, gmail } = await mail.mailboxes();
  assert.equal(gmail, true);
  assert.deepEqual(mailboxes.find((m) => m.path === "INBOX"), { path: "INBOX", name: "INBOX", specialUse: "\\Inbox", subscribed: true, messages: 3, unseen: 2 });
});

test("login rejection is reported as MAIL_AUTH_FAILED with the cause kept", async () => {
  const cause = Object.assign(new Error("AUTHENTICATIONFAILED"), { authenticationFailed: true });
  const { mail } = setup({ connectError: cause, boxes: { INBOX: {} } });
  await assert.rejects(mail.mailboxes(), (error) => error.code === "MAIL_AUTH_FAILED" && error.cause === cause);
});

test("an OAuth connection passes its access token and invalidates it when IMAP rejects it", async () => {
  const made = [];
  let invalidated = 0;
  const cause = Object.assign(new Error("AUTHENTICATIONFAILED"), { authenticationFailed: true });
  const server = fakeServer({ connectError: cause, boxes: { INBOX: {} } });
  const mail = createMailCapability({
    parse: simpleParser,
    makeClient: async (options) => { made.push(options); return server.client; },
    accountNames: ["personal", "work"],
    connection: {
      account: "work", provider: "outlook", host: "outlook.office365.com", port: 993, secure: true, user: "b@outlook.com",
      credentials: async () => ({ accessToken: "tok" }),
      invalidate: () => { invalidated += 1; },
    },
  });
  assert.equal(mail.status().account, "work");
  assert.deepEqual(mail.status().accounts, ["personal", "work"]);
  await assert.rejects(mail.mailboxes(), (error) => error.code === "MAIL_AUTH_FAILED" && /account work/.test(error.message));
  assert.deepEqual(made[0].auth, { user: "b@outlook.com", accessToken: "tok" });
  assert.equal(invalidated, 1);
});

// Sending: real MIME composition (nodemailer's MailComposer), fake SMTP.
async function compose(options, { keepBcc }) {
  const { default: MailComposer } = await import("nodemailer/lib/mail-composer");
  const node = new MailComposer(options).compile();
  node.keepBcc = keepBcc;
  return { raw: await node.build(), messageId: node.messageId(), envelope: node.getEnvelope() };
}

function fakeTransport({ fail } = {}) {
  const sent = [];
  const made = [];
  return {
    sent, made,
    makeTransport: async (options) => {
      made.push(options);
      return {
        async sendMail(mail) {
          if (fail) throw fail;
          sent.push({ envelope: mail.envelope, raw: mail.raw.toString() });
          return { accepted: mail.envelope.to, rejected: [] };
        },
        close() {},
      };
    },
  };
}

const SMTP_SECRETS = { ...SECRETS, MAIL_SMTP_HOST: "smtp.example.test" };

test("send composes MIME, keeps Bcc out of the headers, and files a Sent copy", async () => {
  const smtp = fakeTransport();
  const { mail, server } = setup({ specials: { Sent: "\\Sent" }, boxes: { INBOX: {}, Sent: {} } }, { secrets: SMTP_SECRETS, compose, makeTransport: smtp.makeTransport });
  assert.equal(mail.status().canSend, true);
  const done = await mail.send({ to: "Ann <ann@x.test>, bob@y.test", bcc: ["hid@z.test"], subject: "Hello", text: "Hi there", attachments: [{ filename: "n.txt", content: "note" }] });
  assert.equal(done.sent, true);
  assert.deepEqual(done.to, ["ann@x.test", "bob@y.test"]);
  assert.deepEqual(done.accepted, ["ann@x.test", "bob@y.test", "hid@z.test"]);
  assert.equal(done.savedTo, "Sent");
  assert.deepEqual(smtp.made[0], { host: "smtp.example.test", port: 465, secure: true, auth: { user: "user@example.test", pass: "app-pass" } });
  const raw = smtp.sent[0].raw;
  assert.match(raw, /^To: Ann <ann@x\.test>, bob@y\.test$/m);
  assert.doesNotMatch(raw, /^Bcc:/m);
  assert.match(raw, /filename=n\.txt/);
  const append = server.state.writes.find((w) => w.op === "append");
  assert.equal(append.name, "Sent");
  assert.deepEqual(append.flags, ["\\Seen"]);
});

test("send validates the message and needs an SMTP server", async () => {
  const smtp = fakeTransport();
  const { mail } = setup({ boxes: { INBOX: {} } }, { secrets: SMTP_SECRETS, compose, makeTransport: smtp.makeTransport });
  await assert.rejects(mail.send({ subject: "x", text: "y" }), /at least one of to, cc or bcc/);
  await assert.rejects(mail.send({ to: "not-an-address", subject: "x", text: "y" }), /invalid address/);
  await assert.rejects(mail.send({ to: "a@b.test", subject: "x", text: "y", from: "spoof@x" }), /message\.from is not supported/);
  await assert.rejects(mail.send({ to: "a@b.test", subject: "two\nlines", text: "y" }), /one line/);
  assert.equal(smtp.sent.length, 0);
  const plain = setup({ boxes: { INBOX: {} } }, { compose, makeTransport: smtp.makeTransport });
  assert.equal(plain.mail.status().canSend, false);
  await assert.rejects(plain.mail.send({ to: "a@b.test", subject: "x", text: "y" }), { code: "MAIL_SEND_UNCONFIGURED" });
});

function gmailOAuth(extra = {}) {
  const smtp = fakeTransport(extra);
  const server = fakeServer({
    gmail: true,
    specials: { "[Gmail]/Drafts": "\\Drafts", "[Gmail]/Trash": "\\Trash" },
    boxes: {
      INBOX: { uidValidity: 3, messages: [message(4, { from: "Wendy <w@weekly.test>", subject: "Plans" })] },
      "[Gmail]/Drafts": { uidValidity: 8 },
      "[Gmail]/Trash": { uidValidity: 9 },
    },
  });
  let invalidated = 0;
  const mail = createMailCapability({
    parse: simpleParser, compose, makeTransport: smtp.makeTransport,
    makeClient: async () => server.client,
    connection: {
      account: "gmail", provider: "gmail", host: "imap.gmail.com", port: 993, secure: true,
      smtp: { host: "smtp.gmail.com", port: 465, secure: true }, user: "user@example.test",
      credentials: async () => ({ accessToken: "tok" }), invalidate: () => { invalidated += 1; },
    },
  });
  return { mail, server, smtp, invalidated: () => invalidated };
}

test("reply threads, quotes the original, uses OAuth2 SMTP and marks the original answered", async () => {
  const { mail, server, smtp } = gmailOAuth();
  const done = await mail.reply(4, { text: "Sounds good.\nSee you" });
  assert.equal(done.action, "reply");
  assert.deepEqual(done.to, ["w@weekly.test"]);
  assert.equal(done.subject, "Re: Plans");
  assert.deepEqual(done.inReplyTo, { uid: 4, mailbox: "INBOX" });
  assert.equal(done.answered, true);
  assert.deepEqual(smtp.made[0].auth, { type: "OAuth2", user: "user@example.test", accessToken: "tok" });
  const raw = smtp.sent[0].raw;
  assert.match(raw, /^In-Reply-To: <m@example\.test>$/m);
  assert.match(raw, /^References: <m@example\.test>$/m);
  assert.match(raw, /> body 4/);
  // Gmail files sent mail itself: no APPEND.
  assert.ok(!server.state.writes.some((w) => w.op === "append"));
  assert.ok(server.state.boxes.INBOX.messages.get(4).flags.has("\\Answered"));
});

test("reply all and drafts: Bcc is kept in the draft, nothing is sent", async () => {
  const { mail, server, smtp } = gmailOAuth();
  const done = await mail.reply(4, { text: "Draft", all: true, bcc: "me2@x.test" }, { draft: true });
  assert.equal(done.draft, true);
  assert.equal(done.mailbox, "[Gmail]/Drafts");
  assert.equal(done.uid, 1);
  assert.deepEqual(done.cc, []);
  assert.equal(smtp.sent.length, 0);
  const append = server.state.writes.find((w) => w.op === "append");
  assert.deepEqual(append.flags, ["\\Draft", "\\Seen"]);
  assert.match(append.raw, /^Bcc: me2@x\.test$/m);
  assert.ok(!server.state.boxes.INBOX.messages.get(4).flags.has("\\Answered"));
  await assert.rejects(mail.reply(99, { text: "x" }), { code: "MAIL_MESSAGE_NOT_FOUND" });
});

test("forward inlines the original and needs a recipient; SMTP auth failures invalidate the token", async () => {
  const { mail, smtp } = gmailOAuth();
  await assert.rejects(mail.forward(4, { text: "fyi" }), /forward needs at least one/);
  const done = await mail.forward(4, { to: "c@z.test", text: "fyi" });
  assert.equal(done.subject, "Fwd: Plans");
  assert.deepEqual(done.forwarded, { uid: 4, mailbox: "INBOX" });
  assert.match(smtp.sent[0].raw, /---------- Forwarded message ---------/);
  assert.match(smtp.sent[0].raw, /From: Wendy <w@weekly\.test>/);

  const failing = gmailOAuth({ fail: Object.assign(new Error("Invalid credentials"), { code: "EAUTH", response: "535 5.7.8" }) });
  await assert.rejects(failing.mail.send({ to: "a@b.test", subject: "x", text: "y" }), (e) => e.code === "MAIL_AUTH_FAILED" && /535/.test(e.message));
  assert.equal(failing.invalidated(), 1);
});

test("flag writes change only messages that need it, and undo restores exactly those", async () => {
  const { mail, server } = setup(gmailBoxes());
  const inbox = server.state.boxes.INBOX.messages;
  const done = await mail.markRead({ query: {} });
  assert.equal(done.count, 3);
  assert.deepEqual(done.changed, { "+\\Seen": 2 });
  assert.equal(server.state.writes.at(-1).range, "1:2");
  const back = await mail.undo(done.op);
  assert.deepEqual(back.changed, { "-\\Seen": 2 });
  assert.ok(!inbox.get(1).flags.has("\\Seen") && !inbox.get(2).flags.has("\\Seen"));
  assert.ok(inbox.get(3).flags.has("\\Seen"), "a message that was already read stays read");
});

test("a query label that keeps matching finishes in one call instead of relabeling the same messages", async () => {
  const { mail, server } = setup(gmailBoxes());
  const done = await mail.label({ query: { from: "news@" } }, { add: ["Reference"] });
  assert.equal(done.complete, true);
  assert.equal(done.count, 2);
  const again = await mail.label({ query: { from: "news@" } }, { add: ["Reference"] });
  assert.deepEqual(again.changed, {});
  assert.equal(server.state.writes.filter((w) => w.op === "flagsAdd").length, 1);
});

test("an operation that runs out of time is resumed from its saved record, even by a new instance", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-ops-"));
  try {
    let clock = 0;
    const slow = setup(gmailBoxes(), { cacheDir, budgetMs: 1, now: () => (clock += 1) });
    const started = await slow.mail.archive({ query: {} });
    assert.equal(started.complete, false);
    assert.equal(started.pending, 3);
    const fresh = createMailCapability({
      secrets: SECRETS, env: {}, parse: simpleParser, cacheDir,
      makeClient: async () => slow.server.client,
    });
    const finished = await fresh.resume(started.op);
    assert.equal(finished.complete, true);
    assert.equal(finished.uids, "1:3");
    assert.equal(slow.server.state.boxes.INBOX.messages.size, 0);
    await assert.rejects(fresh.resume("op-nope00-abcdef"), { code: "MAIL_OPERATION_UNKNOWN" });
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("thread selections act on one Gmail conversation; other servers refuse them", async () => {
  const { mail, server } = setup({
    gmail: true,
    specials: { "[Gmail]/All Mail": "\\All" },
    boxes: {
      INBOX: { messages: [message(1, { threadId: "77" }), message(2, { threadId: "77" }), message(3, { threadId: "88" })] },
      "[Gmail]/All Mail": {},
    },
  });
  const done = await mail.archive({ thread: "77" });
  assert.equal(done.uids, "1:2");
  assert.deepEqual([...server.state.boxes.INBOX.messages.keys()], [3]);
  const plain = setup({ boxes: { INBOX: { messages: [message(1)] } } });
  await assert.rejects(plain.mail.markRead({ thread: "77" }), { code: "MAIL_THREADS_UNSUPPORTED" });
});

test("undo of a label removes a Gmail label the operation created; deleteMailbox only deletes empty ones", async () => {
  const { mail, server } = setup(gmailBoxes());
  // Gmail shows labels as mailboxes; the fake creates one when a label is added.
  const realAdd = server.client.messageFlagsAdd;
  server.client.messageFlagsAdd = async (range, flags, opts) => {
    if (opts.useLabels) for (const f of flags) server.state.boxes[f] ??= { uidValidity: 1n, next: 1, messages: new Map() };
    return realAdd.call(server.client, range, flags, opts);
  };
  const done = await mail.label({ query: {} }, { add: ["Fresh"] });
  assert.deepEqual(done.createdLabels, ["Fresh"]);
  const back = await mail.undo(done.op);
  assert.deepEqual(back.deletedLabels, ["Fresh"]);
  assert.equal(server.state.boxes.Fresh, undefined);
  await assert.rejects(mail.deleteMailbox("INBOX"), { code: "MAIL_MAILBOX_PROTECTED" });
  server.state.boxes.Full = { uidValidity: 1n, next: 2, messages: new Map([[1, message(1)]]) };
  await assert.rejects(mail.deleteMailbox("Full"), { code: "MAIL_MAILBOX_NOT_EMPTY" });
  server.state.boxes.Empty = { uidValidity: 1n, next: 1, messages: new Map() };
  assert.deepEqual(await mail.deleteMailbox("Empty"), { action: "deleteMailbox", path: "Empty", deleted: true });
});

test("search view senders groups the matches by sender", async () => {
  const { mail } = setup(gmailBoxes());
  const r = await mail.search({}, { view: "senders" });
  assert.equal(r.total, 3);
  assert.equal(r.senderCount, 2);
  assert.deepEqual(r.senders.map((s) => [s.address, s.count, s.unread]), [["news@shop.test", 2, 1], ["a@example.test", 1, 1]]);
});

test("search view ids returns a UID set", async () => {
  const { mail } = setup(gmailBoxes());
  const ids = await mail.search({}, { view: "ids" });
  assert.deepEqual({ total: ids.total, uids: ids.uids }, { total: 3, uids: "1:3" });
  assert.equal(ids.messages, undefined);
});

test("drafts: updateDraft replaces fields and keeps threading, sendDraft sends it and trashes the draft", async () => {
  const { mail, server, smtp } = gmailOAuth();
  const draft = await mail.reply(4, { text: "first" }, { draft: true });
  const updated = await mail.updateDraft(draft.uid, { text: "second", cc: "c@z.test" });
  assert.equal(updated.replaced.trashed, true);
  assert.notEqual(updated.uid, draft.uid);
  const drafts = server.state.boxes["[Gmail]/Drafts"].messages;
  assert.deepEqual([...drafts.keys()], [updated.uid]);
  const sent = await mail.sendDraft(updated.uid);
  assert.equal(sent.sent, true);
  assert.deepEqual(sent.cc, ["c@z.test"]);
  assert.equal(sent.subject, "Re: Plans");
  assert.equal(sent.draft.trashed, true);
  assert.equal(drafts.size, 0);
  const raw = smtp.sent[0].raw;
  assert.match(raw, /^In-Reply-To: <m@example\.test>$/m);
  assert.match(raw, /second/);
});

test("an HTML reply puts the note above a quoted original", async () => {
  const { mail, smtp } = gmailOAuth();
  await mail.reply(4, { html: "<p>Yes!</p>" });
  const raw = smtp.sent[0].raw;
  assert.match(raw, /Content-Type: text\/html/);
  assert.match(raw, /<p>Yes!<\/p>/);
  assert.match(raw, /<blockquote/);
});

test("a move the server reports as failed counts the messages that did leave the source", async () => {
  const { mail, server } = setup({ ...gmailBoxes(), moveFailsAfter: () => true });
  const result = await mail.trash({ query: { from: "news@shop.test" } });
  assert.equal(result.complete, true);
  assert.equal(result.count, 2);
  assert.equal(server.state.boxes.INBOX.messages.size, 1);
  // Nothing moved at all: still an error.
  const { mail: none, server: noneServer } = setup({ ...gmailBoxes() });
  noneServer.client.messageMove = async () => false;
  await assert.rejects(none.trash([2]), { code: "MAIL_OPERATION_FAILED" });
});

test("IMAP rejects misplaced limits, ambiguous selectors and unknown write fields before connecting", async () => {
  const { mail, made } = setup(gmailBoxes());
  await assert.rejects(mail.archive({ query: {}, max: 1 }), /selection.max/);
  await assert.rejects(mail.trash({ query: {} }, { limit: 5 }), /trash.limit/);
  await assert.rejects(mail.archive({ thread: "23", query: {} }), /exactly one/);
  for (const query of [undefined, null, "", false, 0]) await assert.rejects(mail.markRead({ query }), /selection.query/);
  assert.throws(() => mail.label([1], { add: ["New"], remvoe: ["Old"] }), /label.remvoe/);
  assert.equal(made.length, 0);
});

test("a retained handle follows the caller and continues until done unless seconds is explicit", async () => {
  let clock = 0;
  let current = null;
  const events = [];
  const background = { execution: { current: () => current } };
  const { mail } = setup(gmailBoxes(), { background, budgetMs: 1, now: () => (clock += 1100) });
  current = { signal: new AbortController().signal, progress: event => events.push(event) };
  const short = await mail.archive({ query: {} }, { seconds: 1 });
  assert.equal(short.complete, false);
  const result = await mail.resume(short.op);
  assert.equal(result.complete, true);
  assert.deepEqual(events.at(-1), { unit: "messages", phase: "archive", op: short.op, done: 3, total: 3, pending: 0 });
  const restored = await mail.undo(short.op);
  assert.equal(restored.count, 3);
});

test("cancellation between chunks keeps the committed Mail snapshot and operation ID", async () => {
  const controller = new AbortController();
  let progress;
  const execution = { signal: controller.signal, progress(event) {
    progress = event;
    if (event.done) controller.abort();
  } };
  const boxes = gmailBoxes();
  boxes.boxes.INBOX.messages = Array.from({ length: 251 }, (_, index) => message(index + 1));
  const { mail, server } = setup(boxes, { background: { execution: { current: () => execution } } });
  await assert.rejects(mail.archive({ query: {} }), error => Boolean(progress?.op && error.details?.op === progress.op));
  assert.equal(progress.done, 250);
  assert.equal(progress.pending, 1);
  assert.equal(server.state.boxes.INBOX.messages.size, 1);
});
