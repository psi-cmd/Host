import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

async function startServer(t, env) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "passcode-limit-"));
  const config = path.join(temp, "gateway_mcp.json");
  fs.writeFileSync(config, '{"builtinMounts":false,"sources":[]}');
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url))], {
    cwd: temp,
    env: {
      ...process.env,
      HOST_HOME: temp,
      HOST_SECRETS_FILE: path.join(temp, "no-secrets.env"),
      HOST: "127.0.0.1",
      PORT: "0",
      MCP_GATEWAY_MCP_FILE: config,
      MCP_REQUIRE_AUTH: "true",
      MCP_AUTH_PASSCODE: "right-passcode",
      MCP_PUBLIC_ORIGIN: "https://host.example.test",
      MCP_LOOPBACK_ENABLED: "false",
      MCP_HTTP_LOG_ENABLED: "false",
      MCP_HTTP_LOG_CONSOLE: "false",
      MCP_OAUTH_STORE_FILE: path.join(temp, "oauth.json"),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    fs.rmSync(temp, { recursive: true, force: true });
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, output);
    const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/);
    if (match) return match[1];
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("server did not start:\n" + output);
}

const submit = (baseUrl, passcode, headers = {}) => fetch(baseUrl + "/oauth-passcode", {
  method: "POST",
  redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  body: new URLSearchParams({ passcode, returnTo: "/authorize" }),
});

test("wrong passcodes are limited per client; right ones are not counted", { timeout: 20000 }, async (t) => {
  const baseUrl = await startServer(t, {});
  assert.equal((await submit(baseUrl, "right-passcode")).status, 302);
  for (let i = 0; i < 5; i++) assert.equal((await submit(baseUrl, "wrong")).status, 401);
  const limited = await submit(baseUrl, "wrong");
  assert.equal(limited.status, 429);
  assert.match(await limited.text(), /Too many wrong passcodes/);
  // Once limited, even the right passcode waits out the window.
  assert.equal((await submit(baseUrl, "right-passcode")).status, 429);
});

test("behind a trusted proxy each forwarded client has its own limit", { timeout: 20000 }, async (t) => {
  const baseUrl = await startServer(t, { MCP_TRUST_PROXY: "loopback" });
  const attacker = { "x-forwarded-for": "203.0.113.9" };
  for (let i = 0; i < 5; i++) assert.equal((await submit(baseUrl, "wrong", attacker)).status, 401);
  assert.equal((await submit(baseUrl, "wrong", attacker)).status, 429);
  assert.equal((await submit(baseUrl, "right-passcode", { "x-forwarded-for": "198.51.100.7" })).status, 302);
});
