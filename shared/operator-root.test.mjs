import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { PACKAGE_ROOT, resolveOperatorRoot } from "./operator-root.mjs";

test("operator root defaults to the package root and follows HOST_HOME", () => {
  assert.equal(resolveOperatorRoot({}), PACKAGE_ROOT);
  assert.equal(resolveOperatorRoot({ HOST_HOME: "  " }), PACKAGE_ROOT);
  assert.equal(resolveOperatorRoot({ HOST_HOME: "deploy" }), path.resolve("deploy"));
});

test("HOST_HOME moves deployment files out of the package", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "host-home-"));
  try {
    const probe = `
      const url = (p) => import(${JSON.stringify(pathToFileURL(PACKAGE_ROOT).href)} + "/" + p);
      const secrets = await url("shared/load-secrets.mjs");
      const cache = await url("host/cache-paths.mjs");
      const config = await url("gateway/config.mjs");
      const gatewayMcp = await url("gateway/mcp/config.mjs");
      const hostMcp = await url("host/ns-mcp.mjs");
      const elevated = await url("host/elevated/loader.mjs");
      console.log(JSON.stringify({
        secrets: secrets.DEFAULT_SECRETS_FILE,
        cache: cache.DEFAULT_HOST_CACHE_DIR,
        oauth: config.OAUTH_STORE_FILE,
        gatewayMcp: gatewayMcp.DEFAULT_GATEWAY_MCP_FILE,
        hostMcp: hostMcp.DEFAULT_HOST_MCP_FILE,
        elevated: elevated.DEFAULT_HOST_ELEVATED_DIR,
      }));`;
    const env = { ...process.env, HOST_HOME: home };
    for (const key of ["MCP_OAUTH_STORE_FILE", "HOST_ELEVATED_DIR"]) delete env[key];
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const paths = JSON.parse(run.stdout.trim().split("\n").pop());
    assert.deepEqual(paths, {
      secrets: path.join(home, "secrets.env"),
      cache: path.join(home, ".cache"),
      oauth: path.join(home, "data", "oauth-store.json"),
      gatewayMcp: path.join(home, "gateway_mcp.json"),
      hostMcp: path.join(home, "host_mcp.json"),
      elevated: path.join(home, "host-elevated"),
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
