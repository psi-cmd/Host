import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applySecretsToEnv, loadLocalSecrets, parseSecretsEnv } from "./load-secrets.mjs";

test("parseSecretsEnv accepts export, quotes, and comments", () => {
  const parsed = parseSecretsEnv(`
# comment
export BILIBILI_SESSDATA='abc%2Cdef'
FIGMA_ACCESS_TOKEN="figd_x"
MCP_AUTH_PASSCODE=plain
EMPTY=
`);
  assert.equal(parsed.BILIBILI_SESSDATA, "abc%2Cdef");
  assert.equal(parsed.FIGMA_ACCESS_TOKEN, "figd_x");
  assert.equal(parsed.MCP_AUTH_PASSCODE, "plain");
  assert.equal(parsed.EMPTY, "");
});

test("applySecretsToEnv does not override a non-empty value", () => {
  const env = { MCP_AUTH_PASSCODE: "keep", BILIBILI_SESSDATA: "" };
  applySecretsToEnv({ MCP_AUTH_PASSCODE: "file", BILIBILI_SESSDATA: "sess" }, env);
  assert.equal(env.MCP_AUTH_PASSCODE, "keep");
  assert.equal(env.BILIBILI_SESSDATA, "sess");
});

test("loadLocalSecrets reads a file and skips a missing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-secrets-"));
  const file = path.join(dir, "secrets.env");
  fs.writeFileSync(file, "FIGMA_ACCESS_TOKEN='from-file'\n");
  try {
    const env = {};
    const missing = loadLocalSecrets({ file: path.join(dir, "nope.env"), env });
    assert.equal(missing.loaded, false);
    const loaded = loadLocalSecrets({ file, env });
    assert.equal(loaded.loaded, true);
    assert.deepEqual(loaded.keys, ["FIGMA_ACCESS_TOKEN"]);
    assert.equal(env.FIGMA_ACCESS_TOKEN, "from-file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
