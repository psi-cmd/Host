import assert from "node:assert/strict";
import test from "node:test";
import { simpleParser } from "mailparser";
import { createMailCapability } from "./runtime.mjs";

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

function message(uid, { from = "a@example.test", subject = `s${uid}`, seen = false, labels = [], listUnsubscribe } = {}) {
  return {
    uid,
    flags: new Set(seen ? ["\\Seen"] : []),
    labels: new Set(labels),
    internalDate: new Date(Date.UTC(2026, 10, uid)),
    size: 100 + uid,
    envelope: { from: [{ name: null, address: from }], to: [{ name: null, address: "user@example.test" }], subject, messageId: `<${uid}@x>` },
    source: rawMessage({ from, subject, body: `body ${uid}`, listUnsubscribe }),
  };
}

function uidsOf(range) {
  return String(range).split(",").map(Number);
}

function fakeServer({ gmail = false, specials = {}, boxes = {}, connectError } = {}) {
  const state = { writes: [], locks: [], boxes: {} };
  for (const [name, { uidValidity = 1, messages = [] }] of Object.entries(boxes)) {
    state.boxes[name] = { uidValidity: BigInt(uidValidity), next: Math.max(0, ...messages.map((m) => m.uid)) + 1, messages: new Map(messages.map((m) => [m.uid, m])) };
  }
  const box = (name) => state.boxes[name] ??= { uidValidity: 9n, next: 1, messages: new Map() };
  const matches = (m, q) => (q.all || Object.keys(q).length === 0) ||
    ((q.from === undefined || m.envelope.from[0].address.includes(q.from)) &&
     (q.seen === undefined || m.flags.has("\\Seen") === q.seen) &&
     (q.text === undefined || m.envelope.subject.includes(q.text)));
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
      return { destination: name, uid, uidValidity: target.uidValidity };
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

test("archive moves a query selection to Gmail All Mail and reports the uidMap", async () => {
  const { mail, server } = setup(gmailBoxes());
  const done = await mail.archive({ query: { from: "news@" } });
  assert.equal(done.target, "[Gmail]/All Mail");
  assert.deepEqual(done.uids, [2, 3]);
  assert.equal(done.remaining, 0);
  assert.equal(server.state.locks.at(-1).readOnly, false);
  assert.deepEqual(server.state.writes, [{ op: "move", range: "2,3", destination: "[Gmail]/All Mail", opts: { uid: true } }]);
  assert.deepEqual(done.uidMap, { 2: 1, 3: 2 });
  assert.deepEqual([...server.state.boxes.INBOX.messages.keys()], [1]);
  // Undo from the result alone.
  const back = await mail.move(Object.values(done.uidMap), done.mailbox, { mailbox: done.target });
  assert.deepEqual(back.uids, [1, 2]);
  assert.equal(server.state.boxes.INBOX.messages.size, 3);
});

test("query selections honor limit and report remaining matches", async () => {
  const { mail } = setup(gmailBoxes());
  const done = await mail.trash({ query: {}, limit: 1 });
  assert.deepEqual(done.uids, [3]);
  assert.equal(done.remaining, 2);
  assert.equal(done.target, "[Gmail]/Trash");
});

test("explicit UIDs: uidValidity is checked when given, missing UIDs are skipped", async () => {
  const { mail, server } = setup(gmailBoxes());
  await assert.rejects(mail.move([1], "Receipts", { uidValidity: "4" }), { code: "MAIL_UIDVALIDITY_CHANGED" });
  await assert.rejects(mail.move([1], "INBOX"), { code: "MAIL_SAME_MAILBOX" });
  assert.deepEqual(server.state.writes, []);
  assert.deepEqual(await mail.createMailbox("Receipts"), { action: "createMailbox", path: "Receipts", created: true });
  assert.equal((await mail.createMailbox("Receipts")).created, false);
  const done = await mail.copy([1, 99], "Receipts", { uidValidity: "5" });
  assert.deepEqual(done.uids, [1]);
  assert.deepEqual(done.missing, [99]);
  assert.equal(server.state.writes.at(-1).range, "1");
  assert.equal(server.state.boxes.INBOX.messages.size, 3);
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
    specials: { "[Gmail]/Drafts": "\\Drafts" },
    boxes: {
      INBOX: { uidValidity: 3, messages: [message(4, { from: "Wendy <w@weekly.test>", subject: "Plans" })] },
      "[Gmail]/Drafts": { uidValidity: 8 },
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
