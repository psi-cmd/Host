import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("a running gateway accepts a locally issued token for a nested Host flow", { timeout: 45000 }, async (t) => {
  const scratch = path.join(root, ".scratch");
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, "nested-host-"));
  const inner = path.join(dir, "inner");
  const outer = path.join(dir, "outer");
  fs.mkdirSync(inner);
  fs.mkdirSync(outer);
  const windows = process.platform === "win32";
  let gateway, closeAllHostSessions;
  t.after(async () => {
    await closeAllHostSessions?.("nested Host test finished");
    if (gateway && gateway.exitCode === null && gateway.signalCode === null) {
      const exited = once(gateway, "exit");
      if (windows) spawnSync("taskkill.exe", ["/PID", String(gateway.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else process.kill(-gateway.pid, "SIGTERM");
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  const listeners = [net.createServer(), net.createServer()];
  const [port, linkPort] = await Promise.all(listeners.map(async (listener) => {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    return listener.address().port;
  }));
  await Promise.all(listeners.map(listener => new Promise(resolve => listener.close(resolve))));
  const origin = `http://127.0.0.1:${port}`;
  const url = origin + "/mcp?scope=host";
  const config = path.join(inner, "gateway_mcp.json");
  // Hold a separate upstream's handshake open throughout the first Host call.
  const stalled = net.createServer();
  const sockets = new Set();
  stalled.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  stalled.listen(0, "127.0.0.1");
  await once(stalled, "listening");
  t.after(() => {
    stalled.close();
    for (const socket of sockets) socket.destroy();
  });
  fs.writeFileSync(config, JSON.stringify({ sources: [{
    id: "stalled", scope: "stalled",
    upstream: { url: `http://127.0.0.1:${stalled.address().port}/mcp` },
  }] }));
  const env = {
    ...process.env, HOST: "127.0.0.1", PORT: String(port), HOST_HOME: inner,
    HOST_SECRETS_FILE: path.join(inner, "secrets.env"), MCP_GATEWAY_MCP_FILE: config,
    HOST_LINK_HTTP_PORT: String(linkPort),
    MCP_REQUIRE_AUTH: "true", MCP_AUTH_PASSCODE: "test-only", MCP_PUBLIC_ORIGIN: origin,
    MCP_GATEWAY_MCP_HEALTH_TIMEOUT_MS: "30000",
    MCP_OAUTH_STORE_FILE: path.join(inner, "oauth.json"),
    MCP_HTTP_LOG_ENABLED: "false", MCP_HTTP_LOG_CONSOLE: "false",
  };
  gateway = spawn(process.execPath, ["server.mjs"], {
    cwd: root, env, windowsHide: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  gateway.stdout.on("data", (chunk) => { stdout += chunk; });
  gateway.stderr.on("data", (chunk) => { stderr += chunk; });
  const deadline = Date.now() + 20000;
  for (;;) {
    if (gateway.exitCode !== null || Date.now() > deadline) assert.fail(`Gateway failed to start: ${stderr}`);
    const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (response) {
      await response.body?.cancel();
      assert.equal(response.status, 401);
      break;
    }
    await delay(100);
  }

  // Issue after startup: the live verifier must see the token without restarting.
  const tokenCli = (...args) => execFileSync(process.execPath, ["--run", "host:token", "--", ...args], {
    cwd: root, env, windowsHide: true, encoding: "utf8", timeout: 10000,
  }).trim();
  const token = tokenCli("issue", "--scope", "host", "--ttl", "1h");
  assert.ok(token && !/\s/.test(token));
  process.env.HOST_HOME = outer;
  process.env.HOST_REMOTE_FILE = path.join(outer, "hosts.json");
  process.env.HOST_SECRETS_FILE = path.join(outer, "secrets.env");
  for (const query of ["scope=host,other", "resource=" + encodeURIComponent(origin + "/mcp?scope=other")]) {
    const denied = await fetch(origin + "/mcp?" + query, {
      method: "POST", headers: { Authorization: `Bearer ${token}` },
    });
    await denied.body?.cancel();
    assert.equal(denied.status, 403);
  }
  const login = execFileSync(process.execPath, ["--run", "host:remote", "--", "add", "host-inner", "--url", url, "--token", "-"], {
    cwd: root, input: token + "\r\n", encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  assert.ok(!login.includes(token));
  const runtime = await import("../host/runtime.mjs");
  closeAllHostSessions = runtime.closeAllHostSessions;
  const first = await runtime.runHostEdit('return await host.remote.readme("host-inner");');
  const remoteId = /Host flow id:\s*([a-zA-Z0-9_-]+)/.exec(first.value)?.[1];
  assert.ok(remoteId);
  assert.ok(sockets.size > 0, "Host answered while another upstream was still warming up");
  assert.match(stdout, /gateway MCP health \[host\] UP/);
  assert.doesNotMatch(stdout, /gateway MCP health \[stalled\]/);
  const file = JSON.stringify(path.join(inner, "nested.txt"));
  const write = await runtime.runHostEdit(`! host-inner host_apply remote
host.ns.message = "nested";
await host.write(${file}, host.ns.message);
return host.id;
! <EOF>
return remote.value;`, { id: first.id });
  assert.equal(write.value, remoteId);
  const read = await runtime.runHostEdit(`! host-inner host_apply remote
return [(await host.read(${file})).text, host.ns.message];
! <EOF>
return remote.value;`, { id: first.id });
  assert.deepEqual(read.value, ["nested", "nested"]);
  if (["linux", "darwin"].includes(process.platform) && fs.existsSync("/bin/bash")) {
    const shell = await runtime.runHostEdit(`! host-inner host_apply remote
const profile = host.profiles.list().find(p => p.via === "native" && p.shell === "bash");
return [profile, (await host.run({ on: profile.on }, "printf nested-bash")).stdout.trim()];
! <EOF>
return remote.value;`, { id: first.id });
    const [profile, output] = shell.value;
    assert.ok(first.value.includes(`! ${profile.on} run r`));
    assert.doesNotMatch(first.value, /windows-pwsh|host\.gui\.windows|\{\{[#/]?host_/);
    assert.equal(profile.platform, process.platform === "linux" ? "linux" : "macos");
    assert.equal(profile.arch, process.arch);
    assert.equal(output, "nested-bash");
  }

  const listed = tokenCli("list");
  assert.ok(!listed.includes(token));
  const grants = JSON.parse(listed);
  assert.equal(grants.length, 1);
  tokenCli("revoke", grants[0].id);
  const revoked = await fetch(url, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
  });
  await revoked.body?.cancel();
  assert.equal(revoked.status, 401);
  assert.ok(!stdout.includes(token) && !stderr.includes(token));
});
