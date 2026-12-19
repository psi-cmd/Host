import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { LocalOAuthProvider, PersistentOAuthStore } from "./provider.mjs";

const resourceUrl = new URL("https://host.example.test/mcp");
const client = { client_id: "client-a" };

async function setup(t, options) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oauth-provider-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "oauth.json");
  const clock = { now: Date.UTC(2026, 11, 19) };
  const store = new PersistentOAuthStore(file);
  const provider = new LocalOAuthProvider(resourceUrl, store, { authPasscode: "", now: () => clock.now, ...options });
  // An authorization code as /authorize would leave it.
  const authorize = () => {
    const code = `code-${Math.random()}`;
    provider.codes.set(code, { clientId: client.client_id, redirectUri: "https://client.example.test/cb", resource: resourceUrl.href, scopes: ["host"] });
    return provider.exchangeAuthorizationCode(client, code);
  };
  return { file, clock, store, provider, authorize };
}

const hours = (n) => n * 3600 * 1000;
const days = (n) => n * 86400 * 1000;

test("access tokens expire, and a refresh token renews them while it is used", async (t) => {
  const { clock, provider, authorize } = await setup(t, { accessTokenTtl: 3600, refreshTokenIdle: 30 * 86400 });
  const first = await authorize();
  assert.equal(first.expires_in, 3600);
  assert.ok(first.refresh_token);
  assert.deepEqual((await provider.verifyAccessToken(first.access_token)).scopes, ["host"]);

  clock.now += hours(2);
  await assert.rejects(provider.verifyAccessToken(first.access_token), InvalidTokenError);

  // Used every 20 days for 100 days: never needs the passcode again.
  let refresh = first.refresh_token;
  for (let i = 0; i < 5; i += 1) {
    clock.now += days(20);
    const next = await provider.exchangeRefreshToken(client, refresh);
    await provider.verifyAccessToken(next.access_token);
    await assert.rejects(provider.exchangeRefreshToken(client, refresh), InvalidGrantError, "a used refresh token is refused");
    refresh = next.refresh_token;
  }

  clock.now += days(31);
  await assert.rejects(provider.exchangeRefreshToken(client, refresh), /unused/);
});

test("a refresh token is bound to its client and cannot widen scope", async (t) => {
  const { provider, authorize } = await setup(t, { accessTokenTtl: 3600, refreshTokenIdle: 86400 });
  const { refresh_token } = await authorize();
  await assert.rejects(provider.exchangeRefreshToken({ client_id: "client-b" }, refresh_token), InvalidGrantError);
  await assert.rejects(provider.exchangeRefreshToken(client, refresh_token, ["host", "figma"]), /exceeds/);
  await assert.rejects(provider.exchangeRefreshToken(client, refresh_token, undefined, new URL("https://other.example.test/mcp")), /resource/);
  const narrowed = await provider.exchangeRefreshToken(client, refresh_token, ["host"]);
  assert.equal(narrowed.scope, "host");
});

test("never: access tokens do not expire and come without a refresh token", async (t) => {
  const { clock, provider, authorize } = await setup(t, { accessTokenTtl: null, refreshTokenIdle: null });
  const tokens = await authorize();
  assert.equal(tokens.refresh_token, undefined);
  assert.equal(tokens.expires_in, undefined);
  clock.now += days(3650);
  await provider.verifyAccessToken(tokens.access_token);
});

test("a refresh token with no idle limit keeps working however long it waits", async (t) => {
  const { clock, provider, authorize } = await setup(t, { accessTokenTtl: 3600, refreshTokenIdle: null });
  const { refresh_token } = await authorize();
  clock.now += days(3650);
  assert.ok((await provider.exchangeRefreshToken(client, refresh_token)).access_token);
});

test("tokens issued before expiry existed keep working, and revocation covers refresh tokens", async (t) => {
  const { file, store, provider, authorize } = await setup(t, { accessTokenTtl: 3600, refreshTokenIdle: 86400 });
  await store.setToken("legacy", { clientId: client.client_id, resource: resourceUrl.href, scopes: ["host"], issuedAt: 1 });
  await provider.verifyAccessToken("legacy");
  const { refresh_token } = await authorize();
  await provider.revokeToken(client, { token: refresh_token });
  await assert.rejects(provider.exchangeRefreshToken(client, refresh_token), InvalidGrantError);
  // The store survives a reload with its refresh tokens.
  const reloaded = new PersistentOAuthStore(file);
  await reloaded.ready;
  assert.equal(typeof reloaded.data.refreshTokens, "object");
});
