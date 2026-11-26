import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { selectConnection } from "./accounts.mjs";
import {
  PROVIDERS, accessTokenSource, accountName, canSend, grantedScope, authorizationRequest, clientFor, emailFromIdToken, exchangeCode, openAccounts,
} from "./oauth.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mail-oauth-"));
const idToken = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: Object.fromEntries(init.body) });
    const next = responses.shift();
    return { ok: next.status === undefined || next.status < 400, status: next.status ?? 200, json: async () => next.body };
  };
  return { impl, calls };
}

test("authorization URL carries PKCE S256, state, scope and offline access", () => {
  const request = authorizationRequest("gmail", {
    clientId: "cid", redirectUri: "http://127.0.0.1:5555", loginHint: "a@gmail.com",
    random: (n) => Buffer.alloc(n, 7),
  });
  const url = new URL(request.url);
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  const q = Object.fromEntries(url.searchParams);
  assert.equal(q.client_id, "cid");
  assert.equal(q.scope, "https://mail.google.com/ https://www.googleapis.com/auth/gmail.settings.basic openid email");
  assert.equal(q.access_type, "offline");
  assert.equal(q.code_challenge_method, "S256");
  assert.equal(q.code_challenge, crypto.createHash("sha256").update(request.verifier).digest("base64url"));
  assert.equal(q.state, request.state);
  assert.equal(q.login_hint, "a@gmail.com");
  const outlook = new URL(authorizationRequest("outlook", { clientId: "m", redirectUri: "http://localhost:1" }).url);
  assert.equal(outlook.searchParams.get("scope"), "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/MailboxSettings.ReadWrite offline_access openid email");
  assert.equal(outlook.pathname, "/consumers/oauth2/v2.0/authorize");
});

test("client credentials come from secrets; Outlook needs no secret", () => {
  assert.throws(() => clientFor("gmail", { MAIL_GOOGLE_CLIENT_ID: "x" }, {}), { code: "MAIL_OAUTH_CLIENT_REQUIRED" });
  assert.deepEqual(clientFor("gmail", { MAIL_GOOGLE_CLIENT_ID: "x", MAIL_GOOGLE_CLIENT_SECRET: "y" }, {}), { clientId: "x", clientSecret: "y" });
  assert.deepEqual(clientFor("outlook", { MAIL_MICROSOFT_CLIENT_ID: "m" }, {}), { clientId: "m", clientSecret: "" });
  assert.throws(() => accountName("Bad Name"), /account name/);
});

test("code exchange returns refresh token and the address from the ID token", async () => {
  const { impl, calls } = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", expires_in: 3599, id_token: idToken({ email: "a@gmail.com" }) } }]);
  const tokens = await exchangeCode("gmail", { clientId: "c", clientSecret: "s" }, { code: "k", verifier: "v", redirectUri: "http://127.0.0.1:1", fetchImpl: impl });
  assert.deepEqual(tokens, { accessToken: "at", refreshToken: "rt", expiresIn: 3599, email: "a@gmail.com" });
  assert.deepEqual(calls[0].body, { client_id: "c", client_secret: "s", grant_type: "authorization_code", code: "k", code_verifier: "v", redirect_uri: "http://127.0.0.1:1" });
  assert.equal(emailFromIdToken(idToken({ preferred_username: "b@outlook.com" })), "b@outlook.com");
  assert.equal(emailFromIdToken("garbage"), null);
});

test("refresh caches the access token, persists a rotated refresh token, and maps invalid_grant", async () => {
  const dir = tmp();
  const accounts = openAccounts(dir);
  accounts.save("work", { provider: "outlook", api: "graph", user: "b@outlook.com", refreshToken: "r1" });
  let clock = 1_000_000;
  const { impl, calls } = fakeFetch([
    { body: { access_token: "a1", refresh_token: "r2", expires_in: 3600 } },
    { body: { access_token: "a2", expires_in: 3600 } },
    { status: 400, body: { error: "invalid_grant", error_description: "expired" } },
  ]);
  const source = accessTokenSource({ name: "work", accounts, client: { clientId: "m", clientSecret: "" }, fetchImpl: impl, now: () => clock });
  assert.equal(await source.get(), "a1");
  assert.equal(await source.get(), "a1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://login.microsoftonline.com/consumers/oauth2/v2.0/token");
  assert.equal(calls[0].body.client_secret, undefined);
  assert.equal(calls[0].body.scope, "https://graph.microsoft.com/Mail.ReadWrite offline_access openid email");
  assert.equal(accounts.get("work").refreshToken, "r2");
  clock += 3600_000;
  assert.equal(await source.get(), "a2");
  assert.equal(calls[1].body.refresh_token, "r2");
  source.invalidate();
  await assert.rejects(source.get(), { code: "MAIL_OAUTH_RELOGIN_REQUIRED" });
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "accounts.json")).mode & 0o777, 0o600);
});

test("selectConnection picks the single account, requires a name when several exist", async () => {
  const dir = tmp();
  assert.deepEqual(selectConnection({ cacheDir: dir, secrets: {}, env: {} }), { connection: null, accountNames: [] });
  const accounts = openAccounts(dir);
  accounts.save("personal", { provider: "gmail", user: "a@gmail.com", refreshToken: "r" });
  const only = selectConnection({ cacheDir: dir, secrets: {}, env: {} });
  assert.equal(only.connection.account, "personal");
  assert.equal(only.connection.host, "imap.gmail.com");
  assert.equal(only.connection.user, "a@gmail.com");
  await assert.rejects(only.connection.credentials(), { code: "MAIL_OAUTH_CLIENT_REQUIRED" });

  accounts.save("old", { provider: "outlook", user: "o@outlook.com", refreshToken: "r" });
  assert.throws(() => selectConnection({ cacheDir: dir, env: {}, account: "old" }), (error) =>
    error.code === "MAIL_OAUTH_RELOGIN_REQUIRED" && /npm run mail:login -- outlook old/.test(error.message));
  accounts.remove("old");
  accounts.save("work", { provider: "outlook", api: "graph", user: "b@outlook.com", refreshToken: "r" });
  const password = { MAIL_IMAP_HOST: "imap.qq.com", MAIL_IMAP_USER: "c@qq.com", MAIL_IMAP_PASS: "code" };
  assert.throws(() => selectConnection({ cacheDir: dir, secrets: password, env: {} }), (error) =>
    error.code === "MAIL_ACCOUNT_REQUIRED" && error.details.accounts.join() === "personal,work,imap");
  assert.equal(selectConnection({ cacheDir: dir, secrets: password, env: {}, account: "imap" }).connection.host, "imap.qq.com");
  assert.throws(() => selectConnection({ cacheDir: dir, env: {}, account: "nope" }), { code: "MAIL_ACCOUNT_UNKNOWN" });

  const { impl } = fakeFetch([{ body: { access_token: "tok", expires_in: 3600 } }]);
  const work = selectConnection({ cacheDir: dir, env: {}, secrets: { MAIL_MICROSOFT_CLIENT_ID: "m" }, account: "work", fetchImpl: impl }).connection;
  assert.equal(work.api, "graph");
  assert.equal(work.host, undefined);
  assert.deepEqual(await work.credentials(), { accessToken: "tok" });
});

test("code exchange refuses a token whose granted scopes omit mail access", async () => {
  const { impl } = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", scope: "openid https://www.googleapis.com/auth/userinfo.email" } }]);
  await assert.rejects(
    exchangeCode("gmail", { clientId: "c", clientSecret: "s" }, { code: "k", verifier: "v", redirectUri: "r", fetchImpl: impl }),
    (error) => error.code === "MAIL_OAUTH_SCOPE_MISSING" && /mail\.google\.com/.test(error.message));
  const ok = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", scope: "https://mail.google.com/ openid" } }]);
  assert.equal((await exchangeCode("gmail", { clientId: "c", clientSecret: "s" }, { code: "k", verifier: "v", redirectUri: "r", fetchImpl: ok.impl })).refreshToken, "rt");
});

test("Graph scopes are recognized without their resource prefix", async () => {
  const { impl } = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", scope: "Mail.ReadWrite openid email" } }]);
  const tokens = await exchangeCode("outlook", { clientId: "m", clientSecret: "" }, { code: "k", verifier: "v", redirectUri: "r", fetchImpl: impl });
  assert.equal(tokens.refreshToken, "rt");
  const bad = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", scope: "openid email" } }]);
  await assert.rejects(exchangeCode("outlook", { clientId: "m", clientSecret: "" }, { code: "k", verifier: "v", redirectUri: "r", fetchImpl: bad.impl }), { code: "MAIL_OAUTH_SCOPE_MISSING" });
});

test("m365 signs work/school accounts in through the organizations endpoint for Graph", () => {
  const url = new URL(authorizationRequest("m365", { clientId: "m", redirectUri: "http://localhost:1" }).url);
  assert.equal(url.pathname, "/organizations/oauth2/v2.0/authorize");
  assert.match(url.searchParams.get("scope"), /graph\.microsoft\.com\/Mail\.ReadWrite/);
  assert.deepEqual(clientFor("m365", { MAIL_MICROSOFT_CLIENT_ID: "m" }, {}), { clientId: "m", clientSecret: "" });
});

test("accounts signed in before sending keep refreshing with their old scope and cannot send", () => {
  const legacy = { provider: "outlook", refreshToken: "r" };
  assert.equal(grantedScope(legacy), "https://graph.microsoft.com/Mail.ReadWrite offline_access openid email");
  assert.equal(canSend(legacy), false);
  assert.equal(canSend({ ...legacy, scope: PROVIDERS.outlook.scope }), true);
  assert.equal(canSend({ provider: "gmail", refreshToken: "r" }), true);
});

test("a token request that loses its connection is retried, then fails as MAIL_OAUTH_NETWORK", async () => {
  const { impl } = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", expires_in: 3599, id_token: idToken({ email: "a@gmail.com" }) } }]);
  let drops = 1;
  const flaky = async (url, init) => { if (drops-- > 0) throw new TypeError("fetch failed"); return impl(url, init); };
  const args = { code: "k", verifier: "v", redirectUri: "r" };
  assert.equal((await exchangeCode("gmail", { clientId: "c", clientSecret: "s" }, { ...args, fetchImpl: flaky })).accessToken, "at");
  const down = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(exchangeCode("gmail", { clientId: "c", clientSecret: "s" }, { ...args, fetchImpl: down }), { code: "MAIL_OAUTH_NETWORK" });
});
