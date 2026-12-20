import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { selectConnection } from "./accounts.mjs";
import {
  PROVIDERS, accessTokenSource, accountName, canSend, canManageRules, grantedScope, authorizationRequest, clientFor, exchangeCode, openAccounts,
} from "./oauth.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mail-oauth-"));
const encode = (object) => Buffer.from(JSON.stringify(object)).toString("base64url");
const idToken = (claims) => [
  encode({ alg: "RS256" }),
  encode({ sub: "123", aud: "c", iss: PROVIDERS.gmail.issuer, iat: Math.floor(Date.now()/1000),
    exp: Math.floor(Date.now()/1000) + 3600, ...claims }),
  "mock",
].join(".");

function fakeFetch(responses = []) {
  const calls = [];
  const impl = async (url, init) => {
    if (url.endsWith("/.well-known/openid-configuration")) {
      const issuer = url.split("/.well-known")[0];
      const google = issuer === PROVIDERS.gmail.issuer;
      const base = issuer.replace("/v2.0", "/oauth2/v2.0");
      return Response.json({
        issuer: issuer.replace("/organizations/", "/{tenantid}/"),
        authorization_endpoint: google ? issuer + "/o/oauth2/v2/auth" : base + "/authorize",
        token_endpoint: google ? "https://oauth2.googleapis.com/token" : base + "/token",
        authorization_response_iss_parameter_supported: google,
      });
    }
    calls.push({ url, body: Object.fromEntries(init.body) });
    const next = responses.shift();
    return Response.json({ token_type: "Bearer", ...next.body }, { status: next.status ?? 200 });
  };
  return { impl, calls };
}

async function exchange(name, fetchImpl, modify = () => {}) {
  const request = await authorizationRequest(name, { clientId: "c", clientSecret: name === "gmail" ? "s" : "" },
    { redirectUri: "http://127.0.0.1:1", fetchImpl });
  const callback = new URL("http://127.0.0.1:1/");
  callback.searchParams.set("code", "k");
  callback.searchParams.set("state", request.state);
  if (name === "gmail") callback.searchParams.set("iss", PROVIDERS.gmail.issuer);
  modify(callback.searchParams);
  return exchangeCode(name, request, callback);
}

test("authorization URL carries PKCE S256, state, scope and offline access", async () => {
  const request = await authorizationRequest("gmail", { clientId: "cid" }, {
    redirectUri: "http://127.0.0.1:5555", loginHint: "a@gmail.com",
    fetchImpl: fakeFetch().impl,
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
  const outlook = new URL((await authorizationRequest("outlook", { clientId: "m" }, { redirectUri: "http://localhost:1", fetchImpl: fakeFetch().impl })).url);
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
  const tokens = await exchange("gmail", impl);
  assert.deepEqual(tokens, { scope: PROVIDERS.gmail.scope, accessToken: "at", refreshToken: "rt", expiresIn: 3599, email: "a@gmail.com" });
  const { code_verifier, ...body } = calls[0].body;
  assert.deepEqual(body, { client_id: "c", client_secret: "s", grant_type: "authorization_code", code: "k", redirect_uri: "http://127.0.0.1:1/" });
  assert.ok(code_verifier.length >= 43);
});

test("callback state and issuer are checked before exchanging the code", async () => {
  const { impl, calls } = fakeFetch();
  for (const key of ["state", "iss"]) {
    await assert.rejects(exchange("gmail", impl, (params) => params.delete(key)), { code: "MAIL_OAUTH_TOKEN_FAILED" });
  }
  assert.equal(calls.length, 0);
});

test("tenant-specific Microsoft ID tokens supply preferred_username and reject the wrong audience", async () => {
  const tid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const claims = { tid, iss: "https://login.microsoftonline.com/" + tid + "/v2.0", preferred_username: "user@example.org" };
  const { impl } = fakeFetch(["c", "wrong"].map(aud => ({
    body: { access_token: "at", refresh_token: "rt", id_token: idToken({ ...claims, aud }) },
  })));
  assert.equal((await exchange("m365", impl)).email, claims.preferred_username);
  await assert.rejects(exchange("m365", impl), { code: "MAIL_OAUTH_TOKEN_FAILED" });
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
    exchange("gmail", impl),
    (error) => error.code === "MAIL_OAUTH_SCOPE_MISSING" && /mail\.google\.com/.test(error.message));
  const ok = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", scope: "https://mail.google.com/ openid" } }]);
  const tokens = await exchange("gmail", ok.impl);
  assert.equal(tokens.scope, "https://mail.google.com/ openid");
  assert.equal(canManageRules({ provider: "gmail", ...tokens }), false);
});

test("Graph scopes are recognized without their resource prefix", async () => {
  const { impl } = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", scope: "Mail.ReadWrite openid email" } }]);
  const tokens = await exchange("outlook", impl);
  assert.equal(tokens.refreshToken, "rt");
  assert.equal(tokens.scope, "Mail.ReadWrite openid email");
  assert.equal(canSend({ provider: "outlook", ...tokens }), false);
  assert.equal(canManageRules({ provider: "outlook", ...tokens }), false);
  const bad = fakeFetch([{ body: { access_token: "at", refresh_token: "rt", scope: "openid email" } }]);
  await assert.rejects(exchange("outlook", bad.impl), { code: "MAIL_OAUTH_SCOPE_MISSING" });
});

test("m365 signs work/school accounts in through the organizations endpoint for Graph", async () => {
  const url = new URL((await authorizationRequest("m365", { clientId: "m" }, { redirectUri: "http://localhost:1", fetchImpl: fakeFetch().impl })).url);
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
  const flaky = async (url, init) => { if (init.body && drops-- > 0) throw new TypeError("fetch failed"); return impl(url, init); };
  assert.equal((await exchange("gmail", flaky)).accessToken, "at");
  const down = async (url, init) => { if (init.body) throw new TypeError("fetch failed"); return impl(url, init); };
  await assert.rejects(exchange("gmail", down), { code: "MAIL_OAUTH_NETWORK" });
});

test("refresh corrects a saved full grant and keeps the reduced scope on subsequent refreshes", async (t) => {
  const cacheDir = tmp();
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const accounts = openAccounts(cacheDir);
  accounts.save("work", { provider: "outlook", api: "graph", scope: PROVIDERS.outlook.scope, refreshToken: "r" });
  const { impl, calls } = fakeFetch([
    { body: { access_token: "one", scope: "Mail.ReadWrite" } },
    { body: { access_token: "two", refresh_token: "rotated" } },
  ]);
  const { connection } = selectConnection({ cacheDir, env: { MAIL_MICROSOFT_CLIENT_ID: "m" }, fetchImpl: impl });
  assert.equal(connection.canSend, true);
  await connection.credentials();
  assert.equal(connection.canSend, false);
  assert.equal(connection.canManageRules, false);
  assert.equal(accounts.get("work").scope, "Mail.ReadWrite");
  connection.invalidate();
  assert.equal(connection.canSend, false);
  await connection.credentials();
  assert.equal(calls[1].body.scope, "Mail.ReadWrite");
  assert.equal(accounts.get("work").refreshToken, "rotated");
  assert.equal(accounts.get("work").scope, "Mail.ReadWrite");
});
