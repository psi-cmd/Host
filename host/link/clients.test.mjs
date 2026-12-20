// Conformance of the HostLink/2 shell clients (PowerShell, the Windows native
// helper, the POSIX Python bridge) against a scripted Host: each client is run
// for real and driven through the same requests.
import "../testing/host-link-test-env.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { renderHostLinkPowerShellScript } from "./bootstrap.mjs";
import { decodeBinaryMessage, encodeBinaryMessage, HOST_LINK_SUBPROTOCOL } from "./rpc.mjs";

const NATIVE_WINDOWS = fileURLToPath(new URL("./native-bin/windows-x86_64.v5.exe", import.meta.url));
const PYTHON_BRIDGE = fileURLToPath(new URL("./scripts/websocket-bridge.py", import.meta.url));

function availablePython() {
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  return candidates.find((name) => spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0) || null;
}

// A one-connection fake Host: records the hello, then lets the test send
// requests and await their answers, binary data and notifications.
async function startFakeHost() {
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has(HOST_LINK_SUBPROTOCOL) ? HOST_LINK_SUBPROTOCOL : false),
  });
  let resolveLink;
  const linked = new Promise((resolve) => { resolveLink = resolve; });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const link = {
        ws,
        hello: null,
        answers: new Map(),
        waiters: new Map(),
        notifications: [],
        binary: [],
        events: [],
        nextId: 100,
        request(method, params = {}, id = link.nextId++) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
          return id;
        },
        notify(method, params = {}) { ws.send(JSON.stringify({ jsonrpc: "2.0", method, params })); },
        bytes(kind, channel, payload) { ws.send(encodeBinaryMessage(kind, channel, Buffer.from(payload))); },
        answer(id, timeoutMs = 8000) {
          if (link.answers.has(id)) return Promise.resolve(link.answers.get(id));
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no answer to request ${id}`)), timeoutMs);
            link.waiters.set(id, (message) => { clearTimeout(timer); resolve(message); });
          });
        },
        dataFor(kind, channel) {
          return Buffer.concat(link.binary.filter((item) => item.kind === kind && item.channel === channel).map((item) => item.payload));
        },
      };
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          const item = decodeBinaryMessage(Buffer.from(data));
          link.binary.push(item);
          link.events.push({ type: "binary", ...item });
          return;
        }
        const message = JSON.parse(data.toString());
        if (message.method === "hostlink.hello") {
          link.hello = message;
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { session: "test-session" } }));
          resolveLink(link);
          return;
        }
        link.events.push({ type: "json", message });
        if (message.method) {
          link.notifications.push(message);
          return;
        }
        link.answers.set(message.id, message);
        link.waiters.get(message.id)?.(message);
        link.waiters.delete(message.id);
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}/host-link/connect`,
    linked,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function runClient(command, args) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdout.resume();
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, exited, get stderr() { return stderr; } };
}

async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

async function checkFiles(link, dir) {
  const target = path.join(dir, "out.bin");

  // Exact size commits; data arriving after the commit is dropped.
  let id = link.request("file.write", { path: target, size: 5 });
  link.bytes(2, id, "hel");
  link.bytes(2, id, "lo");
  assert.deepEqual((await link.answer(id)).result, {});
  link.bytes(2, id, "XYZ");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fs.readFileSync(target, "utf8"), "hello");

  // A chunk past the declared size fails the write with code 6 and leaves the file alone.
  id = link.request("file.write", { path: target, size: 3 });
  link.bytes(2, id, "abcd");
  assert.equal((await link.answer(id)).error.code, 6);
  assert.equal(fs.readFileSync(target, "utf8"), "hello");

  // An empty file commits on the request alone.
  const empty = path.join(dir, "nested", "empty.bin");
  id = link.request("file.write", { path: empty, size: 0 });
  assert.deepEqual((await link.answer(id)).result, {});
  assert.equal(fs.readFileSync(empty).length, 0);

  // A cancelled write answers -32800 and commits nothing.
  const cancelled = path.join(dir, "cancelled.bin");
  id = link.request("file.write", { path: cancelled, size: 10 });
  link.bytes(2, id, "12345");
  link.notify("$/cancelRequest", { id });
  assert.equal((await link.answer(id)).error.code, -32800);
  assert.equal(fs.existsSync(cancelled), false);

  // Reads send bytes, then the size.
  const binary = Buffer.from([0, 1, 2, 10, 13, 127, 128, 255]);
  fs.writeFileSync(target, binary);
  id = link.request("file.read", { path: target });
  assert.deepEqual((await link.answer(id)).result, { size: binary.length });
  assert.deepEqual(link.dataFor(2, id), binary);

  id = link.request("file.read", { path: path.join(dir, "missing.bin") });
  assert.equal((await link.answer(id)).error.code, 2);

  id = link.request("file.remove", { path: target });
  assert.deepEqual((await link.answer(id)).result, {});
  assert.equal(fs.existsSync(target), false);
  id = link.request("file.remove", { path: target });
  assert.deepEqual((await link.answer(id)).result, {});
}

async function checkShell(link, command, expected) {
  // Input pipelines right after shell.open; the answer precedes any output.
  const channel = link.request("shell.open", {});
  link.bytes(1, channel, command);
  const opened = await link.answer(channel);
  assert.deepEqual(opened.result, {});
  await waitFor(() => link.dataFor(1, channel).toString("utf8").includes(expected));
  const answerIndex = link.events.findIndex((event) => event.type === "json" && event.message.id === channel);
  const firstOutput = link.events.findIndex((event) => event.type === "binary" && event.channel === channel);
  assert.ok(answerIndex < firstOutput, "shell.open is answered before the shell's first output");

  // A second open of a live channel is refused with code 5.
  link.request("shell.open", {}, channel);
  await waitFor(() => link.events.filter((event) => event.type === "json" && event.message.id === channel).length === 2);
  const refused = link.events.filter((event) => event.type === "json" && event.message.id === channel)[1].message;
  assert.equal(refused.error.code, 5);

  link.notify("shell.close", { channel });
  const exit = await waitFor(() => link.notifications.find((message) => message.method === "shell.exit" && message.params.channel === channel));
  assert.equal(typeof exit.params.status, "number");
}

async function checkReplaced(link, client, expectedCode) {
  link.notify("hostlink.replaced", { profile: "conformance" });
  const code = await Promise.race([
    client.exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`client did not stop after hostlink.replaced: ${client.stderr}`)), 8000)),
  ]);
  if (expectedCode !== undefined) assert.equal(code, expectedCode, client.stderr);
}

async function withClient(t, start, body) {
  const host = await startFakeHost();
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "hostlink-client-"));
  const client = await start(host.url, dir);
  t.after(async () => {
    if (client.child.exitCode === null) client.child.kill();
    await host.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const link = await Promise.race([
    host.linked,
    client.exited.then((code) => { throw new Error(`client exited ${code} before hello: ${client.stderr}`); }),
  ]);
  assert.equal(link.ws.protocol, HOST_LINK_SUBPROTOCOL);
  assert.equal(link.hello.id, 1);
  assert.equal(link.hello.params.profile, "conformance");
  assert.equal(link.hello.params.kind, "shell");
  await body(link, client, dir);
}

test("Windows native helper speaks HostLink/2", { skip: process.platform !== "win32" || !fs.existsSync(NATIVE_WINDOWS) }, async (t) => {
  await withClient(t, (url) => runClient(NATIVE_WINDOWS, [url, "conformance"]), async (link, client, dir) => {
    assert.equal(link.hello.params.shell, "cmd");
    await checkFiles(link, dir);
    await checkShell(link, "echo native-ok\r\n", "native-ok");
    await checkReplaced(link, client, 75);
  });
});

test("PowerShell client speaks HostLink/2", { skip: process.platform !== "win32" }, async (t) => {
  await withClient(t, async (url, dir) => {
    const script = path.join(dir, "connect.ps1");
    await fsp.writeFile(script, renderHostLinkPowerShellScript({ url }), "utf8");
    return runClient("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "conformance"]);
  }, async (link, client, dir) => {
    assert.equal(link.hello.params.shell, "pwsh");
    await checkFiles(link, dir);
    await checkShell(link, "Write-Output pwsh-ok\n", "pwsh-ok");
    await checkReplaced(link, client);
  });
});

test("POSIX Python bridge speaks HostLink/2", async (t) => {
  const python = availablePython();
  if (!python) return t.skip("Python 3 is unavailable");
  await withClient(t, (url) => runClient(python, [PYTHON_BRIDGE, url, "conformance"]), async (link, client, dir) => {
    assert.equal(link.hello.params.shell, "sh");
    await checkFiles(link, dir);
    // Its shells are POSIX process groups.
    if (process.platform !== "win32") await checkShell(link, "echo sh-ok\n", "sh-ok");
    await checkReplaced(link, client, 75);
  });
});
