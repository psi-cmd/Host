import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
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

function postJson({ port, path: requestPath, body }) {
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: requestPath,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(bytes.length),
      },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: text.trim() ? JSON.parse(text) : null }); }
        catch (error) { reject(error); }
      });
    });
    req.once("error", reject);
    req.end(bytes);
  });
}

function availablePython() {
  const candidates = process.env.PYTHON
    ? [process.env.PYTHON]
    : process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const executable of candidates) {
    const args = executable === "py" ? ["-3", "--version"] : ["--version"];
    const result = spawnSync(executable, args, { stdio: "ignore" });
    if (!result.error && result.status === 0) return { executable, prefixArgs: executable === "py" ? ["-3"] : [] };
  }
  return null;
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

test("HostLink HTTP long-poll execution transport routes an interactive profile", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  const bootstrap = await new Promise((resolve, reject) => {
    http.get({
      host: "127.0.0.1",
      port: server.port,
      path: "/host-link/exec.wl?profile=wolfram-http-test",
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "tools.example" },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    }).once("error", reject);
  });
  assert.equal(bootstrap.status, 200);
  assert.equal(bootstrap.headers["cache-control"], "no-store");
  assert.match(bootstrap.text, /https:\/\/tools\.example\/host-link\/exec-http/);
  assert.match(bootstrap.text, /URLSubmit/);

  const registered = await postJson({
    port: server.port,
    path: "/host-link/exec-http",
    body: { profile: "wolfram-http-test", language: "wolfram" },
  });
  assert.equal(registered.status, 200);
  assert.equal(registered.body.registered, true);
  const sessionId = registered.body.sessionId;
  assert.match(sessionId, /^hs[0-9a-f]+$/);

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "wolfram-http-test"));
  const host = createHostApi("host-link-http-exec-test-flow");
  t.after(async () => { await host.close(); });
  const listed = host.profiles.get("wolfram-http-test");
  assert.equal(listed?.kind, "interactive");
  assert.equal(listed?.language, "wolfram");
  assert.deepEqual(listed?.capabilities, ["run", "console"]);

  const runPromise = host.run({ on: "wolfram-http-test", timeoutMs: 3000 }, "40 + 2");
  const poll = await postJson({
    port: server.port,
    path: "/host-link/exec-http",
    body: { sessionId },
  });
  assert.equal(poll.status, 200);
  assert.deepEqual(poll.body.command, { type: "execute", id: "1", source: "40 + 2" });

  const nextPollPromise = postJson({
    port: server.port,
    path: "/host-link/exec-http",
    body: {
      sessionId,
      result: { type: "result", id: "1", status: 0, stdout: "42\n", stderr: "", value: 42 },
    },
  });
  const result = await runPromise;
  assert.equal(result.status, 0);
  assert.equal(result.value, 42);
  assert.equal(result.stdout, "42\n");

  const close = await postJson({
    port: server.port,
    path: "/host-link/exec-http",
    body: { sessionId, close: true },
  });
  assert.equal(close.status, 200);
  assert.equal(close.body.closed, true);
  const trailingPoll = await nextPollPromise;
  assert.equal(trailingPoll.status, 410);
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "wolfram-http-test"));
});

test("interactive JavaScript bootstrap exposes its current closure as a Host profile", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  const bootstrapResponse = await new Promise((resolve, reject) => {
    http.get({
      host: "127.0.0.1",
      port: server.port,
      path: "/host-link/exec.js?profile=page-js",
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ text, headers: res.headers }));
    }).once("error", reject);
  });
  assert.equal(bootstrapResponse.headers["content-disposition"], undefined);
  assert.equal(bootstrapResponse.headers["cache-control"], "no-store");
  const bootstrap = bootstrapResponse.text;

  function installIntoInteractiveClosure(source) {
    let hiddenValue = 40;
    return eval(source);
  }
  const remote = installIntoInteractiveClosure(bootstrap);
  t.after(() => remote.close());

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "page-js"));
  const host = createHostApi("host-link-interactive-test-flow");
  t.after(async () => { await host.close(); });

  const listed = host.profiles.get("page-js");
  assert.equal(listed?.connected, true);
  assert.equal(listed?.kind, "interactive");
  assert.equal(listed?.language, "javascript");
  assert.deepEqual(listed?.capabilities, ["run", "console"]);

  const first = await host.run({ on: "page-js", timeoutMs: 3000 }, "hiddenValue");
  assert.equal(first.status, 0);
  assert.equal(first.value, 40);
  assert.match(first.stdout, /40/);

  const repl = await host.open({ on: "page-js" });
  const changed = await repl.run("hiddenValue += 2");
  assert.equal(changed.status, 0);
  assert.equal(changed.value, 42);

  remote.socket.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "page-js"));
  await waitFor(() => listConnectedProfiles().some((row) => row.on === "page-js"), { timeoutMs: 4000 });
  const afterReconnect = await repl.run("hiddenValue");
  assert.equal(afterReconnect.status, 0);
  assert.equal(afterReconnect.value, 42);
  await repl.close();

  const persisted = await host.run({ on: "page-js", timeoutMs: 3000 }, "hiddenValue");
  assert.equal(persisted.status, 0);
  assert.equal(persisted.value, 42);

  remote.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "page-js"));
});

test("interactive Python bootstrap exposes its current namespace as a Host profile", async (t) => {
  const python = availablePython();
  if (!python) {
    t.skip("Python interpreter not available");
    return;
  }
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  const bootstrapResponse = await new Promise((resolve, reject) => {
    http.get({
      host: "127.0.0.1",
      port: server.port,
      path: "/host-link/exec.py?profile=python-js-test",
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ text, headers: res.headers }));
    }).once("error", reject);
  });
  assert.equal(bootstrapResponse.headers["content-disposition"], undefined);
  assert.equal(bootstrapResponse.headers["cache-control"], "no-store");
  assert.match(bootstrapResponse.text, /^exec\(/);

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-python-exec-"));
  const scriptPath = path.join(dir, "interactive.py");
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  await fsp.writeFile(scriptPath, [
    "hidden_value = 40",
    bootstrapResponse.text,
    "import time",
    "while not __hostlink__._stopped.is_set():",
    "    time.sleep(0.05)",
    "",
  ].join("\n"));
  const child = spawn(python.executable, [...python.prefixArgs, scriptPath], { stdio: ["ignore", "pipe", "pipe"] });
  let childStderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { childStderr += chunk; });
  t.after(() => { if (!child.killed) child.kill(); });

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "python-js-test"), { timeoutMs: 5000 });
  const host = createHostApi("host-link-python-interactive-test-flow");
  t.after(async () => { await host.close(); });

  const listed = host.profiles.get("python-js-test");
  assert.equal(listed?.connected, true);
  assert.equal(listed?.kind, "interactive");
  assert.equal(listed?.language, "python");
  assert.deepEqual(listed?.capabilities, ["run", "console"]);

  const first = await host.run({ on: "python-js-test", timeoutMs: 3000 }, "hidden_value");
  assert.equal(first.status, 0, childStderr);
  assert.equal(first.value, 40);
  assert.match(first.stdout, /40/);

  const repl = await host.open({ on: "python-js-test" });
  const changed = await repl.run("hidden_value += 2\nhidden_value");
  assert.equal(changed.status, 0, childStderr);
  assert.equal(changed.value, 42);
  const printed = await repl.run("print('hello-from-python')");
  assert.equal(printed.status, 0, childStderr);
  assert.match(printed.stdout, /hello-from-python/);
  const created = await repl.run("new_remote_value = hidden_value + 1\nnew_remote_value");
  assert.equal(created.value, 43);
  const persisted = await repl.run("new_remote_value");
  assert.equal(persisted.value, 43);
  await repl.close();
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
