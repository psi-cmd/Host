import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { CLIENT_TOKEN_NEVER_EXPIRES_AT, ClientTokens } from "./client-tokens.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "host-token-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("client grants bind the secret, resource and expiry without storing the bearer", async t => {
  const file = path.join(await fixture(t), "oauth.json");
  const store = new ClientTokens(file, new URL("https://example.org/mcp"));
  assert.deepEqual(await store.list(), []);
  const issue = () => store.issue({ name: "worker", scope: "host", ttl: 60 });
  const token = await issue();
  const [grant] = await store.list();
  assert.equal(grant.name, "worker");
  assert.equal(grant.digest, undefined);
  const raw = await fs.readFile(store.file(grant.id), "utf8");
  assert.ok(!raw.includes(token.split(".")[1]));
  assert.deepEqual((await store.verify(token)).scopes, ["host"]);
  const other = new ClientTokens(file, new URL("https://other.example.org/mcp"));
  await assert.rejects(other.verify(token), InvalidTokenError);
  const second = await issue();
  await assert.rejects(store.verify(token.split(".")[0] + "." + second.split(".")[1]), InvalidTokenError);
  await assert.rejects(store.revoke("../oauth"));
  await store.revoke(grant.id);
  await assert.rejects(store.verify(token), InvalidTokenError);
  const { expiresAt } = await store.verify(second);
  t.mock.method(Date, "now", () => expiresAt * 1000);
  await assert.rejects(store.verify(second), InvalidTokenError);
});

test("token CLI rejects disabled auth, invalid durations and unknown mounts before writing", async t => {
  const home = await fixture(t);
  const config = path.join(home, "gateway_mcp.json");
  await fs.writeFile(config, '{"sources":[]}');
  const file = path.join(home, "oauth.json");
  for (const [args, pattern] of [
    [[], /MCP_REQUIRE_AUTH/], [["--ttl", "0m"], /ttl/], [["--ttl", "366d"], /ttl/],
    [["--scope", "unknown"], /Unknown mount/],
  ]) {
    const result = spawnSync(process.execPath, ["--run", "host:token", "--", "issue", ...args], {
      cwd: new URL("../../", import.meta.url), encoding: "utf8", windowsHide: true,
      env: { ...process.env, HOST_HOME: home, HOST_SECRETS_FILE: path.join(home, "secrets.env"),
        MCP_GATEWAY_MCP_FILE: config, MCP_OAUTH_STORE_FILE: file, MCP_REQUIRE_AUTH: String(args.length > 0) },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, pattern);
  }
  await assert.rejects(fs.stat(file + ".tokens"), { code: "ENOENT" });
});

test("a client token issued with no lifetime never expires but can be revoked", async t => {
  const file = path.join(await fixture(t), "oauth.json");
  const store = new ClientTokens(file, new URL("https://example.org/mcp"));
  const token = await store.issue({ name: "always-on", scope: "host", ttl: null });
  const [grant] = await store.list();
  assert.equal(grant.expiresAt, CLIENT_TOKEN_NEVER_EXPIRES_AT);
  t.mock.method(Date, "now", () => Date.UTC(9000, 0, 1));
  assert.deepEqual((await store.verify(token)).scopes, ["host"]);
  await store.revoke(grant.id);
  await assert.rejects(store.verify(token), InvalidTokenError);
});
