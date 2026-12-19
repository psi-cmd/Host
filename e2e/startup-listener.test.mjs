import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const windows = process.platform === "win32";
const launchers = [
  { name: "node", args: [path.join(root, "server.mjs")] },
  { name: "node --run start", args: ["--run", "start"] },
];

async function reservePort() {
  const server = net.createServer();
  server.listen({ port: 0, host: "::", ipv6Only: false });
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

for (const launcher of launchers) {
  for (const override of [undefined, "::"]) {
    test(`${launcher.name} starts from another directory with ${override ? "explicit dual-stack HOST and a passcode" : "the default loopback HOST"}`, { timeout: 20000 }, async (t) => {
      const scratch = path.join(root, ".scratch");
      fs.mkdirSync(scratch, { recursive: true });
      const temp = fs.mkdtempSync(path.join(scratch, "listener-test-"));
      const cwd = path.join(temp, "outside");
      fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(temp, "gateway-mcp.json"), '{"builtinMounts":false,"sources":[]}');
      const port = await reservePort();
      const env = {
        ...process.env, HOST_HOME: temp, PORT: String(port), HOST_SECRETS_FILE: path.join(temp, "no-secrets.env"),
        MCP_GATEWAY_MCP_FILE: path.join(temp, "gateway-mcp.json"), MCP_REQUIRE_AUTH: override ? "true" : "false",
        MCP_HTTP_LOG_ENABLED: "false", MCP_HTTP_LOG_CONSOLE: "false",
        MCP_OAUTH_STORE_FILE: path.join(temp, "oauth.json"), MCP_PUBLIC_ORIGIN: "http://localhost",
      };
      delete env.HOST;
      if (override) Object.assign(env, { HOST: override, MCP_AUTH_PASSCODE: "listener-test" });
      const child = spawn(process.execPath, launcher.args, { cwd, env, windowsHide: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      t.after(async () => {
        if (child.exitCode === null) {
          const exited = once(child, "exit");
          if (windows) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          else process.kill(-child.pid, "SIGTERM");
          await exited;
        }
        // Only this test's freshly allocated directory is removed.
        assert.ok(temp.startsWith(scratch + path.sep));
        fs.rmSync(temp, { recursive: true, force: true });
      });
      let ready = false;
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) assert.fail(`Startup exited ${child.exitCode}: ${output}`);
        try {
          const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) });
          if (response.ok) { ready = true; break; }
        } catch { /* The child has not opened its listener yet. */ }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(ready, `IPv4 listener did not become ready: ${output}`);
      if (override) {
        const response = await fetch(`http://[::1]:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
        assert.equal(response.status, 200);
        // A client on this machine authenticates with the token file the gateway created.
        const token = fs.readFileSync(path.join(temp, "data", "local-token"), "utf8").trim();
        const call = (authorization) => fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization ? { authorization } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }),
        });
        assert.equal((await call()).status, 401);
        assert.equal((await call(`Bearer hostlocal_${"A".repeat(43)}`)).status, 401);
        assert.notEqual((await call(`Bearer ${token}`)).status, 401);
      } else {
        await assert.rejects(fetch(`http://[::1]:${port}/healthz`, { signal: AbortSignal.timeout(1000) }));
      }
    });
  }
}

test("the gateway refuses to listen beyond this machine without a passcode", (t) => {
  const scratch = path.join(root, ".scratch");
  fs.mkdirSync(scratch, { recursive: true });
  const temp = fs.mkdtempSync(path.join(scratch, "listener-refuse-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const env = {
    ...process.env, HOST_HOME: temp, HOST_SECRETS_FILE: path.join(temp, "no-secrets.env"), HOST: "::", PORT: "0",
    MCP_GATEWAY_MCP_FILE: path.join(temp, "gateway-mcp.json"), MCP_REQUIRE_AUTH: "true", MCP_AUTH_PASSCODE: "",
    MCP_PUBLIC_ORIGIN: "http://localhost", MCP_HTTP_LOG_ENABLED: "false",
  };
  const run = spawnSync(process.execPath, [path.join(root, "server.mjs")], { cwd: temp, env, encoding: "utf8", windowsHide: true, timeout: 15000 });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /will not start: HOST=:: listens beyond this machine, but MCP_AUTH_PASSCODE is empty/);
});

test("gateway defaults and secrets precedence are independent of the launcher", (t) => {
  const scratch = path.join(root, ".scratch");
  fs.mkdirSync(scratch, { recursive: true });
  const temp = fs.mkdtempSync(path.join(scratch, "startup-config-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const file = path.join(temp, "secrets.env");
  const env = { ...process.env, HOST_HOME: temp, HOST_SECRETS_FILE: file };
  delete env.PORT;
  delete env.HOST;
  const probe = 'import {port,host} from "./gateway/config.mjs"; console.log(JSON.stringify({port,host}));';
  function read(overrides = {}) {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd: root, env: { ...env, ...overrides }, encoding: "utf8", windowsHide: true,
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  }
  assert.deepEqual(read(), { port: 10820, host: "127.0.0.1" });
  fs.writeFileSync(file, "PORT=18080\nHOST=::\n");
  assert.deepEqual(read(), { port: 18080, host: "::" });
  assert.deepEqual(read({ PORT: "18081", HOST: "0.0.0.0" }), { port: 18081, host: "0.0.0.0" });
});
