import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  bearerToken,
  createLocalTokenVerifier,
  ensureLocalToken,
  isLocalTokenFormat,
  localGatewayOrigin,
  localTokenExposure,
  localTokenFile,
  readLocalToken,
  rotateLocalToken,
} from "./local-token.mjs";

const tempFile = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-local-token-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "data", "local-token");
};

test("the token is created once and kept across reads", (t) => {
  const file = tempFile(t);
  assert.equal(readLocalToken(file), null);
  const first = ensureLocalToken(file);
  assert.equal(first.created, true);
  assert.ok(isLocalTokenFormat(first.token));
  assert.deepEqual(ensureLocalToken(file), { token: first.token, created: false });
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("the verifier follows a rotation without a restart", (t) => {
  const file = tempFile(t);
  const { token } = ensureLocalToken(file);
  const verifier = createLocalTokenVerifier(file);
  assert.ok(verifier.matches(token));
  assert.ok(!verifier.matches(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")));
  assert.ok(!verifier.matches("host_" + "0".repeat(32)));
  const next = rotateLocalToken(file);
  assert.notEqual(next, token);
  // A coarse mtime still differs by inode: the rotation renames a new file over the old one.
  assert.ok(verifier.matches(next));
  assert.ok(!verifier.matches(token));
  fs.rmSync(file);
  assert.ok(!verifier.matches(next));
});

test("a file that does not hold a token is an error, not an empty token", (t) => {
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "not a token\n");
  assert.throws(() => readLocalToken(file), /does not hold a Host local token/);
  assert.ok(!createLocalTokenVerifier(file).matches("hostlocal_" + "A".repeat(43)));
});

test("exposure checks the Windows profile and the POSIX mode", (t) => {
  assert.equal(localTokenExposure("C:\\Users\\ann\\host\\data\\local-token", { platform: "win32", home: "C:\\Users\\ann" }), null);
  assert.match(localTokenExposure("D:\\host\\data\\local-token", { platform: "win32", home: "C:\\Users\\ann" }), /outside your user profile/);
  if (process.platform !== "win32") {
    const file = tempFile(t);
    ensureLocalToken(file);
    assert.equal(localTokenExposure(file), null);
    fs.chmodSync(file, 0o644);
    assert.match(localTokenExposure(file), /chmod 600/);
  }
});

test("helpers: file location, bearer parsing, local gateway origin", () => {
  assert.equal(localTokenFile({ HOST_LOCAL_TOKEN_FILE: "x/token" }), path.resolve("x/token"));
  assert.equal(bearerToken({ headers: { authorization: "Bearer abc" } }), "abc");
  assert.equal(bearerToken({ headers: { authorization: "Basic abc" } }), "");
  assert.equal(localGatewayOrigin({}), "http://127.0.0.1:10820");
  assert.equal(localGatewayOrigin({ HOST: "::", PORT: "9000" }), "http://127.0.0.1:9000");
  assert.equal(localGatewayOrigin({ HOST: "::1" }), "http://[::1]:10820");
  assert.equal(localGatewayOrigin({ HOST: "192.168.1.6" }), "http://192.168.1.6:10820");
  assert.equal(localGatewayOrigin({ HOST_GATEWAY_URL: "http://127.0.0.1:9000/", PORT: "1" }), "http://127.0.0.1:9000");
});
