import assert from "node:assert/strict";
import test from "node:test";
import { createGraphMailCapability } from "./graph.mjs";
import { graphQuery } from "./graph-query.mjs";
import { searchQuery } from "./normalize.mjs";

const ROOT = "https://graph.microsoft.com/v1.0";

function fakeGraph({ failFirstWith401 = false, throttleOnce = false, dropRepliesOnce = false } = {}) {
  const folders = [
    { id: "inb", displayName: "Inbox", parent: null, wellKnown: "inbox" },
    { id: "news", displayName: "News", parent: "inb" },
    { id: "arc", displayName: "Archive", parent: null, wellKnown: "archive" },
    { id: "del", displayName: "Deleted Items", parent: null, wellKnown: "deleteditems" },
    { id: "jnk", displayName: "Junk Email", parent: null, wellKnown: "junkemail" },
  ];
  const messages = new Map();
  const add = (id, fields) => messages.set(id, {
    id, parentFolderId: "inb", subject: `s-${id}`, isRead: false, isDraft: false, flag: { flagStatus: "notFlagged" },
    categories: [], receivedDateTime: "2026-11-0" + id.slice(-1) + "T10:00:00Z", sentDateTime: "2026-11-01T09:00:00Z",
    from: { emailAddress: { name: "N", address: `${id}@shop.test` } }, toRecipients: [], hasAttachments: false, ...fields,
  });
  add("m1", {});
  add("m2", { isRead: true, categories: ["Old"] });
  add("m3", { flag: { flagStatus: "flagged" }, hasAttachments: true,
    body: { contentType: "text", content: "hello body" },
    internetMessageHeaders: [{ name: "List-Unsubscribe", value: "<https://u.test>" }, { name: "List-Id", value: "<l.test>" }] });
  const state = { calls: [], tokens: 0, unauthorized: failFirstWith401, throttle: throttleOnce, dropReplies: dropRepliesOnce, nextId: 1, sent: [] };

  function json(status, body, headers = {}) {
    return { status, headers, json: async () => body };
  }

  function route(method, rawUrl, body) {
    const url = new URL(rawUrl.startsWith("http") ? rawUrl : ROOT + rawUrl);
    const p = decodeURIComponent(url.pathname.replace("/v1.0", ""));
    let match;
    if (method === "GET" && p === "/me/mailFolders") return json(200, { value: folders.filter((f) => !f.parent).map(view) });
    if (method === "GET" && (match = p.match(/^\/me\/mailFolders\/([^/]+)\/childFolders$/))) return json(200, { value: folders.filter((f) => f.parent === match[1]).map(view) });
    if (method === "GET" && (match = p.match(/^\/me\/mailFolders\/([^/]+)\/messages$/))) {
      const id = folders.find((f) => f.wellKnown === match[1] || f.id === match[1])?.id;
      const filter = url.searchParams.get("$filter") || "";
      const read = /isRead eq (true|false)/.exec(filter)?.[1];
      const conversation = /conversationId eq '([^']*)'/.exec(filter)?.[1];
      const rows = [...messages.values()]
        .filter((m) => m.parentFolderId === id && (read === undefined || String(m.isRead) === read) && (conversation === undefined || m.conversationId === conversation))
        .sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime));
      const top = Number(url.searchParams.get("$top")) || 10;
      const skip = Number(url.searchParams.get("$skip")) || 0;
      const nextUrl = new URL(url);
      nextUrl.searchParams.set("$skip", String(skip + top));
      return json(200, {
        "@odata.count": url.searchParams.has("$search") ? undefined : rows.length,
        value: rows.slice(skip, skip + top),
        ...(skip + top < rows.length ? { "@odata.nextLink": nextUrl.toString() } : {}),
      });
    }
    if (method === "GET" && (match = p.match(/^\/me\/mailFolders\/([^/]+)$/))) {
      const f = folders.find((x) => x.wellKnown === match[1]);
      return f ? json(200, { id: f.id }) : json(404, { error: { code: "ErrorItemNotFound" } });
    }
    if (method === "DELETE" && (match = p.match(/^\/me\/mailFolders\/([^/]+)$/))) {
      const i = folders.findIndex((f) => f.id === match[1]);
      folders.splice(i, 1);
      return json(204, null);
    }
    if (method === "POST" && (p === "/me/mailFolders" || (match = p.match(/^\/me\/mailFolders\/([^/]+)\/childFolders$/)))) {
      const folder = { id: `f${state.nextId++}`, displayName: body.displayName, parent: match?.[1] || null };
      folders.push(folder);
      return json(201, view(folder));
    }
    if (method === "POST" && p === "/me/sendMail") { state.sent.push(body); return json(202, null); }
    if (method === "POST" && p === "/me/messages") {
      const id = `d${state.nextId++}`;
      messages.set(id, { attachments: [], ...body, id, parentFolderId: "drf", isDraft: true });
      return json(201, messages.get(id));
    }
    if (method === "POST" && (match = p.match(/^\/me\/messages\/([^/]+)\/(createReply|createReplyAll|createForward|send)$/))) {
      const message = messages.get(match[1]);
      if (!message) return json(404, { error: { code: "ErrorItemNotFound" } });
      if (match[2] === "send") { state.sent.push({ draft: message }); messages.delete(match[1]); return json(202, null); }
      const id = `d${state.nextId++}`;
      const author = [message.from];
      const draft = {
        id, parentFolderId: "drf", isDraft: true,
        body: { contentType: "html", content: "<html><body><p>quoted</p></body></html>" },
        subject: `${match[2] === "createForward" ? "FW" : "RE"}: ${message.subject}`,
        toRecipients: match[2] === "createForward" ? body.toRecipients : author,
        ccRecipients: match[2] === "createReplyAll" ? message.toRecipients.filter((r) => r.emailAddress.address !== "x@outlook.com") : [],
        bccRecipients: [], attachments: [],
      };
      messages.set(id, draft);
      return json(201, draft);
    }
    if (method === "POST" && (match = p.match(/^\/me\/messages\/([^/]+)\/attachments$/))) {
      messages.get(match[1]).attachments.push(body);
      return json(201, body);
    }
    if ((match = p.match(/^\/me\/messages\/([^/]+)(\/(move|copy|attachments))?$/))) {
      const message = messages.get(match[1]);
      if (!message) return json(404, { error: { code: "ErrorItemNotFound" } });
      if (method === "GET" && match[3] === "attachments") return json(200, { value: [{ name: "a.pdf", contentType: "application/pdf", size: 5 }] });
      if (method === "GET") return json(200, message);
      if (method === "PATCH") { Object.assign(message, body); return json(200, message); }
      if (method === "POST") {
        const newId = `${match[1]}-${match[3]}`;
        const moved = { ...message, id: newId, parentFolderId: body.destinationId };
        if (match[3] === "move") messages.delete(match[1]);
        messages.set(newId, moved);
        return json(201, moved);
      }
    }
    return json(400, { error: { code: "BadRoute", message: `${method} ${p}` } });
  }

  function view(f) {
    const rows = [...messages.values()].filter((m) => m.parentFolderId === f.id);
    return { id: f.id, displayName: f.displayName, childFolderCount: folders.filter((x) => x.parent === f.id).length, totalItemCount: rows.length, unreadItemCount: rows.filter((m) => !m.isRead).length };
  }

  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ method: init.method, url, body, auth: init.headers.authorization, prefer: init.headers.prefer });
    if (state.unauthorized) { state.unauthorized = false; return json(401, { error: { code: "InvalidAuthenticationToken" } }); }
    return route(init.method, url, body);
  };
  return { state, messages, folders, fetchImpl };
}

// The batch fake above needs the sub-replies' bodies resolved; wrap fetch.
function server(options) {
  const fake = fakeGraph(options);
  const inner = fake.fetchImpl;
  fake.fetchImpl = async (url, init) => {
    if (url !== `${ROOT}/$batch`) return inner(url, init);
    const body = JSON.parse(init.body);
    fake.state.calls.push({ method: "POST", url, body });
    if (fake.state.unauthorized) { fake.state.unauthorized = false; return { status: 401, json: async () => ({}) }; }
    const responses = [];
    for (const r of body.requests) {
      if (fake.state.throttle && r.method !== "GET") {
        fake.state.throttle = false;
        responses.push({ id: r.id, status: 429, headers: { "retry-after": "0" } });
        continue;
      }
      const reply = await inner(ROOT + r.url, { method: r.method, headers: {}, body: r.body === undefined ? undefined : JSON.stringify(r.body) });
      fake.state.calls.pop();
      responses.push({ id: r.id, status: reply.status, body: await reply.json() });
    }
    if (fake.state.dropReplies && body.requests.some((r) => r.method === "PATCH")) { fake.state.dropReplies = false; return { status: 200, json: async () => ({ responses: [] }) }; }
    return { status: 200, json: async () => ({ responses }) };
  };
  return fake;
}

function setup(options, { canSend } = {}) {
  const fake = server(options);
  let invalidated = 0;
  const mail = createGraphMailCapability({
    accountNames: ["formal", "gmail"],
    fetchImpl: fake.fetchImpl,
    sleep: async () => {},
    connection: {
      account: "formal", provider: "outlook", api: "graph", user: "x@outlook.com", canSend,
      credentials: async () => ({ accessToken: `tok${fake.state.tokens++}` }),
      invalidate: () => { invalidated += 1; },
    },
  });
  return { mail, fake, invalidated: () => invalidated };
}

test("graphQuery: flags and dates go to $filter, words to KQL $search, addresses are matched locally", () => {
  const plain = graphQuery(searchQuery({ seen: false, flagged: true, since: "2026-06-01", before: "2026-07-01" }));
  assert.equal(plain.search, null);
  assert.equal(plain.filter, "receivedDateTime ge 2026-06-01T00:00:00.000Z and receivedDateTime lt 2026-07-01T00:00:00.000Z and isRead eq false and flag/flagStatus eq 'flagged'");
  const all = graphQuery(searchQuery({}));
  assert.equal(all.filter, "receivedDateTime ge 1970-01-01T00:00:00.000Z");
  const text = graphQuery(searchQuery({ from: "news@shop.test", subject: "Weekly deals", text: 'big "sale"', seen: true }));
  assert.equal(text.search, '"subject:Weekly subject:deals big sale"');
  assert.equal(text.filter, null);
  const from = (address) => ({ emailAddress: { address } });
  assert.equal(text.predicate({ isRead: true, receivedDateTime: "2026-01-01T00:00:00Z", from: from("News@Shop.test") }), true);
  assert.equal(text.predicate({ isRead: false, receivedDateTime: "2026-01-01T00:00:00Z", from: from("news@shop.test") }), false);
  assert.equal(text.predicate({ isRead: true, receivedDateTime: "2026-01-01T00:00:00Z", from: from("other@x.test") }), false);
  const domain = graphQuery(searchQuery({ from: "linkedin.com", seen: false }));
  assert.equal(domain.search, null);
  assert.equal(domain.exact, false);
  assert.match(domain.filter, /isRead eq false/);
  assert.equal(plain.exact, true);
  assert.throws(() => graphQuery(searchQuery({ gmraw: "x" })), { code: "MAIL_QUERY_UNSUPPORTED" });
  assert.throws(() => graphQuery(searchQuery({ or: [{ seen: true }, { flagged: true }] })), { code: "MAIL_QUERY_UNSUPPORTED" });
});

test("mailboxes builds folder paths and marks well-known folders", async () => {
  const { mail } = setup();
  const { mailboxes } = await mail.mailboxes();
  assert.deepEqual(mailboxes.map((m) => [m.path, m.specialUse]), [
    ["Inbox", "\\Inbox"], ["Inbox/News", null], ["Archive", "\\Archive"], ["Deleted Items", "\\Trash"], ["Junk Email", "\\Junk"],
  ]);
  assert.equal(mailboxes[0].messages, 3);
  assert.equal(mailboxes[0].unseen, 2);
  assert.equal(mail.status().api, "graph");
  assert.equal(mail.status().connected, true);
});

test("search pages newest first with a count; a 401 refreshes the token once", async () => {
  const { mail, fake, invalidated } = setup({ failFirstWith401: true });
  const page = await mail.search({}, { limit: 2 });
  assert.equal(invalidated(), 1);
  assert.equal(fake.state.calls[1].auth, "Bearer tok1");
  assert.equal(page.total, 3);
  assert.deepEqual(page.messages.map((m) => m.id), ["m3", "m2"]);
  assert.deepEqual(page.messages[0].flags, ["\\Flagged"]);
  assert.equal(page.messages[0].from[0].address, "m3@shop.test");
  const url = new URL(fake.state.calls.at(-1).url);
  assert.equal(url.searchParams.get("$orderby"), "receivedDateTime desc");
  assert.match(url.searchParams.get("$filter"), /^receivedDateTime ge /);
  const rest = await mail.search({}, { limit: 2, offset: 2 });
  assert.deepEqual(rest.messages.map((m) => m.id), ["m1"]);
  const text = await mail.search({ from: "shop", seen: false });
  assert.equal(text.total, 2, "an address scan that reaches the end knows its total");
  assert.deepEqual(text.messages.map((m) => m.id), ["m3", "m1"]);
});

test("get reads text, list headers and attachments without marking read", async () => {
  const { mail, fake } = setup();
  const got = await mail.get("m3", { maxChars: 5 });
  assert.equal(got.text, "hello");
  assert.equal(got.textTruncated, true);
  assert.equal(got.mailbox, "Inbox");
  assert.equal(got.listUnsubscribe, "<https://u.test>");
  assert.equal(got.listId, "<l.test>");
  assert.deepEqual(got.attachments, [{ filename: "a.pdf", contentType: "application/pdf", size: 5 }]);
  assert.equal(fake.state.calls.find((c) => c.url.includes("/me/messages/m3?")).prefer, 'outlook.body-content-type="text"');
  assert.equal(fake.messages.get("m3").isRead, false);
  assert.ok(!fake.state.calls.some((c) => c.method === "PATCH"));
  await assert.rejects(mail.get("nope"), { code: "MAIL_MESSAGE_NOT_FOUND" });
});

test("archive and move go through $batch, report the idMap and missing ids, and survive throttling", async () => {
  const { mail, fake } = setup({ throttleOnce: true });
  const done = await mail.archive(["m1", "gone"]);
  assert.equal(done.target, "Archive");
  assert.deepEqual(done.ids, ["m1"]);
  assert.deepEqual(done.missing, ["gone"]);
  assert.deepEqual(done.idMap, { m1: "m1-move" });
  assert.equal(fake.messages.get("m1-move").parentFolderId, "arc");
  const back = await mail.undo(done.op);
  assert.equal(back.target, "Inbox");
  assert.equal(back.undoOf, done.op);
  assert.equal(fake.messages.get("m1-move-move").parentFolderId, "inb");
  await assert.rejects(mail.move(["m2"], "inbox"), { code: "MAIL_SAME_MAILBOX" });
  await assert.rejects(mail.move(["m2"], "Nowhere"), { code: "MAIL_MAILBOX_OPEN_FAILED" });
  const trashed = await mail.trash({ query: { seen: true } });
  assert.equal(trashed.target, "Deleted Items");
  assert.deepEqual(trashed.ids, ["m2"]);
  assert.equal(trashed.complete, true);
  assert.equal(trashed.pending, 0);
});

test("flags map to isRead and flag; other flags and \\Deleted are refused", async () => {
  const { mail, fake } = setup();
  await mail.markRead(["m1"]);
  assert.equal(fake.messages.get("m1").isRead, true);
  await mail.star({ query: { seen: true }, limit: 5 });
  assert.equal(fake.messages.get("m2").flag.flagStatus, "flagged");
  await mail.setFlags(["m3"], { add: ["\\Seen"], remove: ["\\Flagged"] });
  assert.equal(fake.messages.get("m3").isRead, true);
  assert.equal(fake.messages.get("m3").flag.flagStatus, "notFlagged");
  assert.throws(() => mail.setFlags(["m1"], { add: ["\\Deleted"] }), { code: "MAIL_FLAG_FORBIDDEN" });
  assert.throws(() => mail.setFlags(["m1"], { add: ["$Custom"] }), { code: "MAIL_FLAG_UNSUPPORTED" });
});

test("label edits Outlook categories, keeping the others", async () => {
  const { mail, fake } = setup();
  const done = await mail.label(["m2", "gone"], { add: ["Receipts"], remove: ["old"] });
  assert.deepEqual(done.ids, ["m2"]);
  assert.deepEqual(done.missing, ["gone"]);
  assert.deepEqual(fake.messages.get("m2").categories, ["Receipts"]);
  await mail.label(["m2"], { add: ["Shopping List"] });
  assert.deepEqual(fake.messages.get("m2").categories, ["Receipts", "Shopping List"]);
});

test("createMailbox creates missing path segments and reuses existing ones", async () => {
  const { mail, fake } = setup();
  assert.deepEqual(await mail.createMailbox("Inbox/News/2026"), { action: "createMailbox", path: "Inbox/News/2026", created: true });
  assert.equal(fake.folders.at(-1).parent, "news");
  assert.equal((await mail.createMailbox("inbox/news")).created, false);
  const moved = await mail.move(["m3"], "Inbox/News/2026");
  assert.equal(moved.target, "Inbox/News/2026");
});

test("send posts sendMail with recipients and attachments; draft creates a message instead", async () => {
  const { mail, fake } = setup();
  assert.equal(mail.status().canSend, true);
  const done = await mail.send({ to: ["Ann <ann@x.test>"], cc: "c@x.test", subject: "Hi", html: "<p>Hi</p>", attachments: [{ filename: "a.txt", content: "aGk=", encoding: "base64" }] });
  assert.deepEqual(done, { action: "send", sent: true, to: ["ann@x.test"], cc: ["c@x.test"], bcc: [], subject: "Hi", attachments: ["a.txt"] });
  const { message, saveToSentItems } = fake.state.sent[0];
  assert.equal(saveToSentItems, true);
  assert.deepEqual(message.toRecipients, [{ emailAddress: { address: "ann@x.test", name: "Ann" } }]);
  assert.deepEqual(message.body, { contentType: "HTML", content: "<p>Hi</p>" });
  assert.equal(message.attachments[0].contentBytes, "aGk=");
  const draft = await mail.send({ subject: "Later", text: "t" }, { draft: true });
  assert.equal(draft.draft, true);
  assert.equal(fake.messages.get(draft.id).isDraft, true);
  assert.equal(fake.state.sent.length, 1);
});

test("reply builds on createReply, adds recipients, puts the note above the quote and sends", async () => {
  const { mail, fake } = setup();
  const done = await mail.reply("m2", { text: "Thanks <3\nBye", cc: "boss@x.test" });
  assert.equal(done.sent, true);
  assert.deepEqual(done.to, ["m2@shop.test"]);
  assert.deepEqual(done.cc, ["boss@x.test"]);
  assert.equal(done.subject, "RE: s-m2");
  assert.deepEqual(done.inReplyTo, { id: "m2" });
  const sentDraft = fake.state.sent[0].draft;
  assert.equal(sentDraft.body.content, "<html><body><div>Thanks &lt;3<br>Bye</div><br><p>quoted</p></body></html>");
  const draft = await mail.reply("m1", { text: "maybe", all: true }, { draft: true });
  assert.equal(draft.draft, true);
  assert.ok(fake.messages.has(draft.id));
  assert.equal(fake.state.sent.length, 1);
  await assert.rejects(mail.reply("gone", { text: "x" }), { code: "MAIL_MESSAGE_NOT_FOUND" });
});

test("forward needs a recipient and attaches extra files", async () => {
  const { mail, fake } = setup();
  await assert.rejects(mail.forward("m3", { text: "fyi" }), /forward needs at least one/);
  const done = await mail.forward("m3", { to: "c@z.test", text: "fyi", attachments: [{ filename: "n.txt", content: "note" }] });
  assert.deepEqual(done.to, ["c@z.test"]);
  assert.deepEqual(done.forwarded, { id: "m3" });
  assert.equal(fake.state.sent[0].draft.attachments[0].name, "n.txt");
});

test("an account signed in without Mail.Send can draft but not send", async () => {
  const { mail, fake } = setup(undefined, { canSend: false });
  assert.equal(mail.status().canSend, false);
  await assert.rejects(mail.send({ to: "a@b.test", subject: "x", text: "y" }), { code: "MAIL_SEND_NOT_GRANTED" });
  await assert.rejects(mail.reply("m1", { text: "x" }), { code: "MAIL_SEND_NOT_GRANTED" });
  assert.equal((await mail.reply("m1", { text: "x" }, { draft: true })).draft, true);
  assert.equal(fake.state.sent.length, 0);
});

test("flag writes patch only messages that change, and undo restores exactly those", async () => {
  const { mail, fake } = setup();
  const done = await mail.markRead({ query: {} });
  assert.equal(done.complete, true);
  assert.equal(done.count, 3);
  assert.deepEqual(done.changed, { "+\\Seen": 2 });
  const back = await mail.undo(done.op);
  assert.deepEqual(back.changed, { "-\\Seen": 2 });
  assert.equal(fake.messages.get("m1").isRead, false);
  assert.equal(fake.messages.get("m2").isRead, true, "a message that was already read stays read");
  const labelled = await mail.label({ query: {} }, { add: ["Old"] });
  assert.deepEqual(labelled.changed, { "+Old": 2 });
  await mail.undo(labelled.op);
  assert.deepEqual(fake.messages.get("m2").categories, ["Old"]);
  assert.deepEqual(fake.messages.get("m1").categories, []);
});

test("large query selections page in all matches and resume when the time budget runs out", async () => {
  const fake = server();
  for (let i = 0; i < 1200; i += 1) fake.messages.set(`b${i}`, { ...fake.messages.get("m1"), id: `b${i}`, receivedDateTime: `2026-10-01T00:00:${String(i % 60).padStart(2, "0")}Z` });
  let clock = 0;
  const connection = { account: "formal", provider: "outlook", api: "graph", user: "x@outlook.com", credentials: async () => ({ accessToken: "t" }) };
  const mail = createGraphMailCapability({ connection, fetchImpl: fake.fetchImpl, sleep: async () => {}, budgetMs: 5, now: () => (clock += 1) });
  const first = await mail.markRead({ query: { seen: false } });
  assert.equal(first.complete, false);
  let result = first;
  for (let i = 0; i < 100 && !result.complete; i += 1) result = await mail.resume(first.op);
  assert.equal(result.complete, true);
  assert.equal(result.count, 1202);
  assert.equal(result.idsOmitted, true);
  assert.ok([...fake.messages.values()].every((m) => m.isRead));
});

test("text searches report the Graph result cap", async () => {
  const fake = server();
  for (let i = 0; i < 1100; i += 1) fake.messages.set(`b${i}`, { ...fake.messages.get("m1"), id: `b${i}` });
  const connection = { account: "formal", provider: "outlook", api: "graph", user: "x@outlook.com", credentials: async () => ({ accessToken: "t" }) };
  const mail = createGraphMailCapability({ connection, fetchImpl: fake.fetchImpl, sleep: async () => {} });
  const found = await mail.search({ subject: "s" }, { view: "ids", limit: 5000 });
  assert.equal(found.capped, true);
  const done = await mail.star({ query: { subject: "s" } });
  assert.equal(done.capped, true);
  const scan = await mail.star({ query: { from: "shop" } });
  assert.equal(scan.capped, undefined);
  assert.equal(scan.count, 1103);
});

test("thread selections act on one conversation in the folder", async () => {
  const { mail, fake } = setup();
  fake.messages.get("m1").conversationId = "c1";
  fake.messages.get("m3").conversationId = "c1";
  const done = await mail.archive({ thread: "c1" });
  assert.equal(done.count, 2);
  assert.deepEqual(Object.keys(done.idMap).sort(), ["m1", "m3"]);
  assert.equal(fake.messages.get("m2").parentFolderId, "inb");
});

test("updateDraft patches only the given fields and sendDraft sends it", async () => {
  const { mail, fake } = setup();
  const draft = await mail.send({ to: "a@b.test", subject: "Later", text: "t" }, { draft: true });
  const updated = await mail.updateDraft(draft.id, { subject: "Now", attachments: [{ filename: "n.txt", content: "x" }] });
  assert.deepEqual(updated.updated, ["subject", "attachments"]);
  const patch = fake.state.calls.find((c) => c.method === "PATCH");
  assert.deepEqual(patch.body, { subject: "Now" });
  const sent = await mail.sendDraft(draft.id);
  assert.equal(sent.sent, true);
  assert.equal(fake.state.sent[0].draft.subject, "Now");
  await assert.rejects(mail.sendDraft("gone"), { code: "MAIL_MESSAGE_NOT_FOUND" });
});

test("a batch reply that loses its PATCH results is retried, so applied changes still count for undo", async () => {
  const { mail, fake } = setup({ dropRepliesOnce: true });
  const done = await mail.label({ query: {} }, { add: ["Kept"] });
  assert.equal(done.failedCount, undefined);
  assert.equal(done.count, 3);
  assert.deepEqual(done.changed, { "+Kept": 3 });
  await mail.undo(done.op);
  assert.ok([...fake.messages.values()].every((m) => !m.categories.includes("Kept")));
  const patch = fake.state.calls.find((c) => c.url.endsWith("/$batch") && c.body.requests.some((r) => r.method === "PATCH"));
  assert.equal(patch.body.requests[0].headers.prefer, "return=minimal");
});

test("seconds runs past the default budget with the Host apply deadline paused", async () => {
  const fake = server();
  for (let i = 0; i < 300; i += 1) fake.messages.set(`b${i}`, { ...fake.messages.get("m1"), id: `b${i}` });
  let clock = 0;
  let paused = 0;
  const background = { deadline: { runPaused: async (work) => { paused += 1; return work(); } } };
  const connection = { account: "formal", provider: "outlook", api: "graph", user: "x@outlook.com", credentials: async () => ({ accessToken: "t" }) };
  const mail = createGraphMailCapability({ connection, fetchImpl: fake.fetchImpl, sleep: async () => {}, budgetMs: 5, now: () => (clock += 1), background });
  const short = await mail.markRead({ query: {} });
  assert.equal(short.complete, false);
  assert.equal(paused, 0);
  await assert.rejects(mail.undo(short.op, { dryRun: true }), /undo.dryRun/);
  await assert.rejects(mail.undo(short.op, { seconds: 0 }), RangeError);
  await assert.rejects(mail.resume(short.op, { limit: 1 }), /resume.limit/);
  const long = await mail.resume(short.op, { seconds: 120 });
  assert.ok(long.count > short.count);
  assert.equal(long.complete, true);
  assert.equal(paused, 1);
  await assert.rejects(mail.markRead({ query: {} }, { seconds: 999 }), RangeError);
});

test("deleteMailbox deletes only empty, non-special folders", async () => {
  const { mail, fake } = setup();
  fake.messages.get("m1").parentFolderId = "news";
  await assert.rejects(mail.deleteMailbox("Archive"), { code: "MAIL_MAILBOX_PROTECTED" });
  await assert.rejects(mail.deleteMailbox("Inbox/News"), { code: "MAIL_MAILBOX_NOT_EMPTY" });
  await mail.createMailbox("Empty");
  assert.deepEqual(await mail.deleteMailbox("Empty"), { action: "deleteMailbox", path: "Empty", deleted: true });
  assert.ok(!fake.folders.some((f) => f.displayName === "Empty"));
});

test("search view senders groups a folder by sender", async () => {
  const { mail } = setup();
  const r = await mail.search({}, { view: "senders" });
  assert.equal(r.total, 3);
  assert.equal(r.senderCount, 3);
  assert.deepEqual(r.senders[0], { address: "m1@shop.test", name: "N", count: 1, unread: 1, newest: "2026-11-01T10:00:00Z" });
  const filtered = await mail.search({ from: "m2@" }, { view: "senders" });
  assert.deepEqual(filtered.senders.map((s) => s.address), ["m2@shop.test"]);
});

test("graphQuery: or branches of senders and subjects are matched locally", async () => {
  const { predicateFields } = await import("./graph-query.mjs");
  const query = searchQuery({ seen: false, or: [{ from: "slate" }, { subject: "Verification Code" }] });
  const plan = graphQuery(query);
  assert.equal(plan.search, null);
  assert.equal(plan.exact, false);
  assert.match(predicateFields(query), /subject/);
  assert.match(predicateFields(query), /from/);
  const message = (from, subject, isRead = false) => ({ from: { emailAddress: { address: from } }, subject, isRead, receivedDateTime: "2026-11-01T00:00:00Z" });
  assert.ok(plan.predicate(message("news@stevenslateaudio.com", "Sale")));
  assert.ok(plan.predicate(message("a@b.c", "Your verification code")));
  assert.ok(!plan.predicate(message("a@b.c", "Your verification code", true)));
  assert.ok(!plan.predicate(message("a@b.c", "hello")));
  assert.throws(() => graphQuery(searchQuery({ or: [{ from: "a" }, { body: "b" }] })), { code: "MAIL_QUERY_UNSUPPORTED" });
});

test("Graph rejects unknown fields before folder lookup or message writes", async () => {
  const { mail, fake } = setup();
  await assert.rejects(mail.archive({ query: {}, max: 5 }), /selection.max/);
  await assert.rejects(mail.trash({ query: {} }, { folder: "News" }), /trash.folder/);
  await assert.rejects(mail.move({ query: {}, thread: "id" }, "News"), /exactly one/);
  assert.throws(() => mail.label(["m1"], { add: ["New"], removeAll: true }), /label.removeAll/);
  assert.equal(fake.state.calls.length, 0);
});

test("Graph publishes selection and write progress and finishes beyond the standalone budget", async () => {
  const fake = server();
  const events = [];
  const execution = { signal: new AbortController().signal, progress: event => events.push(event) };
  const background = { execution: { current: () => execution } };
  const connection = { account: "formal", provider: "outlook", api: "graph", credentials: async () => ({ accessToken: "t" }) };
  let clock = 0;
  const mail = createGraphMailCapability({ connection, fetchImpl: fake.fetchImpl, budgetMs: 1, now: () => ++clock, background });
  const result = await mail.markRead({ query: { seen: false } });
  assert.equal(result.complete, true);
  assert.equal(events[0].phase, "select");
  assert.deepEqual(events.at(-1), { phase: "markRead", op: result.op, done: 2, total: 2, pending: 0 });
});
