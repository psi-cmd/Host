import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createGraphMailCapability } from "./graph.mjs";
import { fromRest, pageConnection, restPath, toRest } from "./page.mjs";

const TOKEN_KEY = "msal.3|acct|login.windows.net|accesstoken|client|tenant|https://outlook.office.com/mail.readwrite";

// A fake Outlook web page: run(source) evaluates the page-side code against a
// localStorage holding an MSAL token and a fetch serving the REST API.
function fakePage({ host = "outlook.cloud.microsoft", token = true, routes = {} } = {}) {
  const requests = [];
  const storage = new Map(token ? [[TOKEN_KEY, JSON.stringify({
    credentialType: "AccessToken", secret: "page-secret", target: "https://outlook.office.com/Mail.ReadWrite https://outlook.office.com/Mail.Send",
    expiresOn: String(Math.floor(Date.now() / 1000) + 3600),
  })]] : []);
  const localStorage = { getItem: (k) => storage.get(k) ?? null };
  const fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    requests.push({ method: init.method || "GET", path: pathname + decodeURIComponent(search), auth: init.headers?.authorization, body: init.body ? JSON.parse(init.body) : undefined });
    const handler = Object.entries(routes).find(([pattern]) => new RegExp(pattern).test(`${init.method || "GET"} ${pathname}${search}`))?.[1];
    const [status, body] = handler ? handler(init.body ? JSON.parse(init.body) : undefined) : [404, { error: { code: "ErrorItemNotFound" } }];
    return { status, headers: { get: () => null }, text: async () => (body === null ? "" : JSON.stringify(body)) };
  };
  const context = vm.createContext({
    location: { host, origin: `https://${host}`, href: `https://${host}/mail/` },
    fetch, JSON, Date, Promise, Array, Object, Number, String, Math,
  });
  // Object.keys(localStorage) in the page lists storage keys.
  context.localStorage = new Proxy(localStorage, { ownKeys: () => [...storage.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) });
  const runs = [];
  const hostApi = {
    async run({ on }, source) {
      runs.push(on);
      const value = await vm.runInContext(source, context);
      return { status: 0, value: JSON.parse(JSON.stringify(value)) };
    },
  };
  return { host: hostApi, requests, runs };
}

const REST_ROUTES = {
  "^GET /api/v2.0/me$": () => [200, { EmailAddress: "student@school.edu", DisplayName: "Student" }],
  "^GET /api/v2.0/me/mailFolders\\?": () => [200, { value: [{ Id: "INBOX-ID", DisplayName: "Inbox", ChildFolderCount: 0, TotalItemCount: 1, UnreadItemCount: 1 }] }],
  "^GET /api/v2.0/me/mailFolders/inbox": () => [200, { Id: "INBOX-ID" }],
  "^GET /api/v2.0/me/messages/m1\\?": () => [200, { "@odata.id": "x", "@odata.etag": "y", Id: "m1", IsRead: false, Flag: { FlagStatus: "NotFlagged" }, Categories: [] }],
  "^PATCH /api/v2.0/me/messages/m1$": () => [200, null],
};

test("toRest and fromRest translate Graph names, enums and attachment types", () => {
  assert.deepEqual(toRest({ flag: { flagStatus: "flagged" }, body: { contentType: "html", content: "<p>x</p>" }, "@odata.type": "#microsoft.graph.fileAttachment", contentType: "text/plain" }), {
    Flag: { FlagStatus: "Flagged" }, Body: { ContentType: "HTML", Content: "<p>x</p>" }, "@odata.type": "#Microsoft.OutlookServices.FileAttachment", ContentType: "text/plain",
  });
  assert.deepEqual(fromRest({ Id: "m", Flag: { FlagStatus: "NotFlagged" }, Body: { ContentType: "HTML" }, From: { EmailAddress: { Address: "a@b.c" } }, "@odata.nextLink": "https://outlook.cloud.microsoft/api/v2.0/me/messages?$skip=10" }), {
    id: "m", flag: { flagStatus: "notFlagged" }, body: { contentType: "html" }, from: { emailAddress: { address: "a@b.c" } }, "@odata.nextLink": "https://outlook.cloud.microsoft/api/v2.0/me/messages?$skip=10",
  });
});

test("restPath maps Graph URLs and the page's own next links, and refuses other hosts", () => {
  assert.equal(restPath("https://graph.microsoft.com/v1.0/me/mailFolders?$top=100"), "/me/mailFolders?$top=100");
  assert.equal(restPath("/me/messages/x/move"), "/me/messages/x/move");
  assert.equal(restPath("https://outlook.cloud.microsoft/api/v2.0/me/messages?$skip=1000"), "/me/messages?$skip=1000");
  assert.equal(restPath("https://example.com/api/v2.0/me"), null);
});

test("a page profile drives the Graph backend: folders, and flag writes batched in one page run", async () => {
  const page = fakePage({ routes: REST_ROUTES });
  const { connection, fetchImpl } = await pageConnection({ host: page.host, on: "mail-js" });
  assert.equal(connection.account, "page-mail-js");
  assert.equal(connection.user, "student@school.edu");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-page-"));
  const mail = createGraphMailCapability({ connection, fetchImpl, cacheDir });
  const { mailboxes } = await mail.mailboxes();
  assert.deepEqual(mailboxes.map((b) => [b.path, b.specialUse, b.messages]), [["Inbox", "\\Inbox", 1]]);

  const runsBefore = page.runs.length;
  const starred = await mail.star(["m1"]);
  assert.equal(starred.count, 1);
  assert.deepEqual(starred.changed, { "+\\Flagged": 1 });
  const patch = page.requests.find((r) => r.method === "PATCH");
  assert.deepEqual(patch.body, { Flag: { FlagStatus: "Flagged" } });
  // The token is used inside the page only; Host never handles it.
  assert.equal(patch.auth, "Bearer page-secret");
  assert.ok(page.runs.length - runsBefore <= 4, "batched reads and writes each take one page run");
});

test("pages that are not Outlook, or hold no token, fail with clear codes", async () => {
  await assert.rejects(pageConnection({ host: fakePage({ host: "mail.google.com" }).host, on: "g" }), { code: "MAIL_PAGE_UNSUPPORTED" });
  await assert.rejects(pageConnection({ host: fakePage({ token: false, routes: REST_ROUTES }).host, on: "x" }), { code: "MAIL_PAGE_TOKEN_MISSING" });
  const gone = { run: async () => { throw new Error("profile mail-js is not connected"); } };
  await assert.rejects(pageConnection({ host: gone, on: "mail-js" }), { code: "MAIL_PAGE_UNAVAILABLE" });
});

test("a HostLink transport that drops and reconnects is waited for, then the request runs", async () => {
  const page = fakePage({ routes: REST_ROUTES });
  let drops = 0;
  const flaky = {
    async run(target, source) {
      if (source.includes("PAGE_RUNNER") || source.includes("localStorage")) {
        if (drops++ < 2) throw new Error("HostLink profile mail-js disconnected");
      }
      return page.host.run(target, source);
    },
  };
  const waits = [];
  const { connection, fetchImpl } = await pageConnection({ host: flaky, on: "mail-js", sleep: async (ms) => { waits.push(ms); } });
  assert.equal(connection.user, "student@school.edu");
  assert.deepEqual(waits, [2000, 4000]);
  const gone = { run: async (target, source) => (source.includes("localStorage") ? Promise.reject(new Error("HostLink profile mail-js disconnected")) : page.host.run(target, source)) };
  await assert.rejects(pageConnection({ host: gone, on: "mail-js", sleep: async () => {} }), { code: "MAIL_PAGE_UNAVAILABLE" });
  assert.ok(fetchImpl);
});
