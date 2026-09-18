import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { startHostLinkServer } from "./link-server.mjs";
import { createHostApi, listConnectedProfiles } from "./runtime.mjs";

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("timed out waiting for condition");
}

function waitWebSocketOpen(socket) {
  return new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
  });
}

test("HostLink sidecar serves WebSocket bootstrap scripts through HTTP", async (t) => {
  const nativeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-native-"));
  const fakeNative = Buffer.from("fake-darwin-arm64-helper\n");
  await fsp.writeFile(path.join(nativeDir, "darwin-arm64"), fakeNative);
  t.after(() => fsp.rm(nativeDir, { recursive: true, force: true }));
  const server = await startHostLinkServer({ port: 0, nativeDir });
  t.after(() => server.close());
  const body = await new Promise((resolve, reject) => {
    const req = http.get({
      host: "127.0.0.1",
      port: server.port,
      path: "/host-link/connect.ps1",
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "tools.example" },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve(text));
    });
    req.once("error", reject);
  });
  assert.match(body, /wss:\/\/tools\.example\/host-link\/connect/);
  assert.match(body, /ClientWebSocket/);
  assert.match(body, /HOSTLINK\/1 CONNECT \$Profile pwsh/);

  const shell = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/host-link/connect.sh" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve(text));
    }).once("error", reject);
  });
  assert.match(shell, /command -v websocat/);
  assert.match(shell, /command -v python3/);
  assert.match(shell, /Sec-WebSocket-Key/);
  assert.match(shell, /Darwin:arm64\) NATIVE_TARGET=darwin-arm64/);
  assert.match(shell, /Darwin:x86_64\) NATIVE_TARGET=darwin-x86_64/);
  assert.match(shell, new RegExp(`127\\.0\\.0\\.1:${server.port}/host-link/bin/darwin-arm64`));
  assert.match(shell, new RegExp(crypto.createHash("sha256").update(fakeNative).digest("hex")));

  const downloaded = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/host-link/bin/darwin-arm64" }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).once("error", reject);
  });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers["content-type"], "application/octet-stream");
  assert.equal(downloaded.headers["x-hostlink-sha256"], crypto.createHash("sha256").update(fakeNative).digest("hex"));
  assert.deepEqual(downloaded.body, fakeNative);

  const missing = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/host-link/bin/darwin-x86_64" }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    }).once("error", reject);
  });
  assert.equal(missing, 404);
});

test("HostLink WebSocket connection becomes a runtime-wide profile and routes host.run", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  const remote = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  remote.binaryType = "arraybuffer";
  await waitWebSocketOpen(remote);
  remote.send(new TextEncoder().encode("HOSTLINK/1 CONNECT lab-box sh\n"));
  t.after(() => remote.close());

  let buffered = "";
  remote.addEventListener("message", (event) => {
    if (typeof event.data === "string") buffered += event.data;
    else buffered += Buffer.from(event.data).toString("utf8");
    const marker = /(__HOST_LINK_[0-9a-f]+__|__MCP_HOST_END_[0-9a-f]+__)/.exec(buffered)?.[1];
    if (!marker) return;
    buffered = "";
    remote.send(new TextEncoder().encode(`hello-from-remote\n${marker}:0\n`));
  });

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "lab-box"));
  const host = createHostApi("host-link-test-flow");
  t.after(async () => { await host.close(); });

  const listed = host.profiles.list().find((row) => row.on === "lab-box");
  assert.equal(listed?.connected, true);
  assert.deepEqual(listed?.capabilities, ["run", "console", "write", "patch"]);

  const consoleHandle = await host.open({ on: "lab-box" });
  const consoleResult = await consoleHandle.run("printf console");
  assert.equal(consoleResult.status, 0);
  assert.match(consoleResult.stdout, /hello-from-remote/);
  await consoleHandle.close();

  const result = await host.run({ on: "lab-box", timeoutMs: 3000 }, "printf hello");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /hello-from-remote/);
  const result2 = await host.run({ on: "lab-box", timeoutMs: 3000 }, "printf again");
  assert.equal(result2.status, 0);
  assert.match(result2.stdout, /hello-from-remote/);

  remote.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "lab-box"));
});


test("Windows PowerShell bootstrap connects with ClientWebSocket", { skip: process.platform !== "win32" }, async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-pwsh-"));
  const scriptPath = path.join(dir, "connect.ps1");
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const script = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/host-link/connect.ps1" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve(text));
    }).once("error", reject);
  });
  await fsp.writeFile(scriptPath, script, "utf8");
  const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "win-ws"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  t.after(() => { if (!child.killed) child.kill(); });
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "win-ws"), { timeoutMs: 6000 });
  const host = createHostApi("host-link-pwsh-test-flow");
  t.after(async () => { await host.close(); });
  const result = await host.run({ on: "win-ws", timeoutMs: 4000 }, "Write-Output 42");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /42/);
  const result2 = await host.run({ on: "win-ws", timeoutMs: 4000 }, "Write-Output 43");
  assert.equal(result2.status, 0);
  assert.match(result2.stdout, /43/);
  child.kill();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "win-ws"), { timeoutMs: 4000 });
});
