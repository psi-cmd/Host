import { testLocalToken } from "../testing/host-link-test-env.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { startHostLinkServer } from "./server.mjs";
import { createHostApi, listConnectedProfiles, runHostEdit } from "../runtime.mjs";
import { describeActiveHostLinkTransfers } from "../profiles/host-link.mjs";
import { connectFakeHostLinkRemote, fakeFileStore } from "../testing/fake-host-link-remote.mjs";

// Bootstrap URLs must come from the test's own listener, not the operator's
// deployment origin that secrets.env may set.
delete process.env.MCP_PUBLIC_ORIGIN;

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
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

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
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

function httpRequest({ port, method = "GET", path: requestPath, headers = {}, body = undefined }) {
  const bytes = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: requestPath,
      method,
      headers: {
        ...(bytes ? { "content-type": "application/json", "content-length": String(bytes.length) } : {}),
        ...headers,
      },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, headers: res.headers, text, body: text.trim() ? JSON.parse(text) : null }); }
        catch { resolve({ status: res.statusCode, headers: res.headers, text, body: null }); }
      });
    });
    req.once("error", reject);
    req.end(bytes || undefined);
  });
}

const getText = (port, requestPath, headers = {}) => httpRequest({ port, path: requestPath, headers }).then((res) => res.text);

// The internal console proxy a Host shell opens for one logical shell channel.
function openShellProxy(port, profile) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: `/__host-link/open?profile=${profile}`,
      headers: { connection: "Upgrade", upgrade: "hostlink", authorization: `Bearer ${testLocalToken}` },
    });
    req.once("upgrade", (_res, socket, head) => {
      let pending = Buffer.from(head || Buffer.alloc(0));
      const finish = () => {
        const newline = pending.indexOf(0x0a);
        if (newline < 0) return false;
        const ready = pending.subarray(0, newline).toString("utf8").replace(/\r$/, "");
        const rest = pending.subarray(newline + 1);
        socket.off("data", onData);
        resolve({ socket, ready, rest });
        return true;
      };
      const onData = (chunk) => {
        pending = Buffer.concat([pending, Buffer.from(chunk)]);
        finish();
      };
      if (!finish()) socket.on("data", onData);
      socket.once("error", reject);
    });
    req.once("response", (res) => reject(new Error(`unexpected internal proxy HTTP ${res.statusCode}`)));
    req.once("error", reject);
    req.end();
  });
}

const shellHello = (profile, shell = "sh") => ({ profile, kind: "shell", shell, client: { name: "test", version: "0" } });
const FULL_SHELL_CAPABILITIES = ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"];

function execHttp(port) {
  return (session, body, method = "POST") => httpRequest({
    port,
    method,
    path: "/host-link/exec-http",
    headers: session ? { "hostlink-session": session } : {},
    body,
  });
}

const execHello = (profile, language = "wolfram") => ({ jsonrpc: "2.0", id: 1, method: "hostlink.hello", params: { profile, kind: "exec", language } });

test("HostLink sidecar serves WebSocket bootstrap scripts through HTTP", async (t) => {
  const nativeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-native-"));
  const fakeNative = Buffer.from("fake-darwin-arm64-helper\n");
  const fakeNativeX64 = Buffer.from("fake-darwin-x86_64-helper\n");
  const staleNative = Buffer.from("stale-hostlink-1-helper\n");
  await fsp.writeFile(path.join(nativeDir, "darwin-arm64.v5"), fakeNative);
  await fsp.writeFile(path.join(nativeDir, "darwin-x86_64.v5"), fakeNativeX64);
  await fsp.writeFile(path.join(nativeDir, "windows-x86_64.v3.exe"), staleNative);
  t.after(() => fsp.rm(nativeDir, { recursive: true, force: true }));
  const server = await startHostLinkServer({ port: 0, nativeDir });
  t.after(() => server.close());

  const body = await getText(server.port, "/host-link/connect.ps1", { "x-forwarded-proto": "https", "x-forwarded-host": "tools.example" });
  assert.match(body, /wss:\/\/tools\.example\/host-link\/connect/);
  assert.match(body, /ClientWebSocket/);
  assert.match(body, /AddSubProtocol\('hostlink\.v2'\)/);
  assert.match(body, /hostlink\.hello/);
  assert.doesNotMatch(body, /HOSTLINK\/1/);

  const shell = await getText(server.port, "/host-link/connect.sh");
  assert.match(shell, /command -v python3/);
  assert.match(shell, /import json/);
  assert.match(shell, /Sec-WebSocket-Protocol: hostlink\.v2/);
  assert.match(shell, /hostlink\.hello/);
  assert.doesNotMatch(shell, /HOSTLINK\/1/);
  assert.match(shell, /HOSTLINK_STATUS.*75/);
  assert.match(shell, /Darwin:arm64\) NATIVE_TARGET=darwin-arm64/);
  assert.match(shell, /Darwin:x86_64\) NATIVE_TARGET=darwin-x86_64/);
  assert.match(shell, new RegExp(`127\\.0\\.0\\.1:${server.port}/host-link/bin/darwin-arm64`));
  assert.match(shell, new RegExp(crypto.createHash("sha256").update(fakeNative).digest("hex")));
  assert.match(shell, new RegExp(crypto.createHash("sha256").update(fakeNativeX64).digest("hex")));

  // A HostLink/1 helper is never published.
  const cmd = await getText(server.port, "/host-link/connect.cmd");
  assert.doesNotMatch(cmd, new RegExp(crypto.createHash("sha256").update(staleNative).digest("hex")));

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
});

test("HostLink refuses a WebSocket without the hostlink.v2 subprotocol", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  for (const protocols of [[], ["hostlink.v1"]]) {
    await assert.rejects(
      () => connectFakeHostLinkRemote({ port: server.port, protocols, hello: shellHello("no-proto") }),
      (error) => {
        assert.equal(error.status, 426);
        assert.equal(error.headers["sec-websocket-protocol"], "hostlink.v2");
        return true;
      },
    );
  }

  // A HostLink/1 handshake line on a v2 socket is a protocol error.
  const raw = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`, ["hostlink.v2"]);
  await waitWebSocketOpen(raw);
  const closed = new Promise((resolve) => raw.addEventListener("close", (event) => resolve(event.code), { once: true }));
  raw.send("HOSTLINK/1 SHELL lab-box sh files-v1 single-owner-v1\n");
  assert.equal(await closed, 1002);
  assert.equal(listConnectedProfiles().some((row) => row.on === "lab-box"), false);
});

test("HostLink hello answers a session and rejects an invalid profile", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  const bad = await connectFakeHostLinkRemote({ port: server.port, hello: shellHello("Bad Name") });
  assert.equal(bad.hello.error.code, -32602);
  assert.equal((await bad.closed).code, 1008);

  const good = await connectFakeHostLinkRemote({ port: server.port, hello: shellHello("hello-box") });
  t.after(() => good.close());
  assert.match(String(good.hello.result.session), /\S/);
  const listed = await waitFor(() => listConnectedProfiles().find((row) => row.on === "hello-box"));
  assert.deepEqual(listed.capabilities, FULL_SHELL_CAPABILITIES);
  good.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "hello-box"));
});

test("HostLink shell channels multiplex on one connection, with input pipelined after shell.open", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  const proxies = [];
  let remote = null;
  t.after(() => {
    for (const proxy of proxies) proxy.socket.destroy();
    remote?.close();
    void server.close();
  });

  const opened = [];
  const answered = new Set();
  const earlyInput = [];
  const closedChannels = [];
  remote = await connectFakeHostLinkRemote({
    port: server.port,
    hello: shellHello("mux-box"),
    onRequest(message, link) {
      if (message.method === "shell.open") {
        opened.push(message.id);
        // Answer late: input sent before the answer must still arrive in order.
        setTimeout(() => { answered.add(message.id); link.result(message.id, {}); }, 30);
      } else if (message.method === "shell.close") {
        closedChannels.push(message.params.channel);
      }
    },
    onBinary(kind, channel, payload, link) {
      assert.equal(kind, 1);
      if (!answered.has(channel)) earlyInput.push(channel);
      const input = payload.toString("utf8");
      const slow = input.includes("slow-command");
      setTimeout(() => link.bytes(1, channel, `${slow ? "slow" : "fast"}-remote`), slow ? 120 : 10);
    },
  });
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "mux-box"));

  const [slowProxy, fastProxy] = await Promise.all([openShellProxy(server.port, "mux-box"), openShellProxy(server.port, "mux-box")]);
  proxies.push(slowProxy, fastProxy);
  assert.equal(slowProxy.ready, "HOSTLINK/2 READY sh");
  const order = [];
  const receive = ({ socket, rest }, label) => new Promise((resolve, reject) => {
    let text = rest.toString("utf8");
    const done = () => {
      if (!text.includes(`${label}-remote`)) return false;
      order.push(label);
      resolve(text);
      return true;
    };
    if (done()) return;
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      done();
    });
    socket.once("error", reject);
  });
  const slowResult = receive(slowProxy, "slow");
  const fastResult = receive(fastProxy, "fast");
  slowProxy.socket.write("slow-command");
  fastProxy.socket.write("fast-command");
  await Promise.all([slowResult, fastResult]);
  assert.deepEqual(order, ["fast", "slow"]);
  assert.equal(new Set(opened).size, 2);
  assert.ok(earlyInput.length > 0, "input was pipelined before shell.open was answered");

  // A shell.exit ends that channel's proxy; closing a proxy sends shell.close.
  const fastChannel = opened[1];
  const ended = await Promise.race([
    new Promise((resolve) => fastProxy.socket.once("close", () => resolve("fast"))),
    new Promise((resolve) => slowProxy.socket.once("close", () => resolve("slow"))),
    (async () => { remote.notify("shell.exit", { channel: fastChannel, status: 0 }); await new Promise((r) => setTimeout(r, 3000)); return "none"; })(),
  ]);
  assert.notEqual(ended, "none");
  const survivor = ended === "fast" ? slowProxy : fastProxy;
  survivor.socket.destroy();
  await waitFor(() => closedChannels.length >= 1);
  assert.ok(closedChannels.every((channel) => opened.includes(channel)));
  assert.equal(closedChannels.includes(fastChannel), false, "an exited channel is not closed again");

  remote.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "mux-box"));
});

test("HostLink shell.open failure closes the console proxy", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  let remote = null;
  t.after(() => { remote?.close(); void server.close(); });
  remote = await connectFakeHostLinkRemote({
    port: server.port,
    hello: shellHello("nostart-box"),
    onRequest(message, link) {
      if (message.method === "shell.open") link.error(message.id, 5, "failed to start shell");
    },
  });
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "nostart-box"));
  const proxy = await openShellProxy(server.port, "nostart-box");
  await new Promise((resolve) => proxy.socket.once("close", resolve));
});

test("HostLink newer same-name shell permanently replaces the older connection", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  const remotes = [];
  t.after(() => { for (const remote of remotes) remote.close(); void server.close(); });

  const replacedNotes = [];
  const first = await connectFakeHostLinkRemote({
    port: server.port,
    hello: shellHello("replace-box"),
    onRequest(message) { if (message.method === "hostlink.replaced") replacedNotes.push(message); },
  });
  remotes.push(first);
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "replace-box"));

  const second = await connectFakeHostLinkRemote({ port: server.port, hello: shellHello("replace-box") });
  remotes.push(second);
  assert.ok(second.hello.result);
  await Promise.race([
    first.closed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("replaced connection did not close")), 3000)),
  ]);
  assert.equal(replacedNotes.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const listed = listConnectedProfiles().find((row) => row.on === "replace-box");
  assert.deepEqual(listed.capabilities, FULL_SHELL_CAPABILITIES);

  second.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "replace-box"));
});

test("HostLink file RPC transfers exact bytes as binary messages", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  let remote = null;
  t.after(() => { remote?.close(); void server.close(); });

  const store = fakeFileStore();
  const methods = [];
  remote = await connectFakeHostLinkRemote({
    port: server.port,
    hello: shellHello("file-box"),
    onRequest(message, link) {
      methods.push(message.method);
      store.onRequest(message, link);
    },
    onBinary: (kind, channel, payload, link) => store.onBinary(kind, channel, payload, link),
  });

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "file-box"));
  const host = createHostApi("host-link-file-rpc-test-flow");
  t.after(async () => { await host.close(); });
  assert.deepEqual(host.profiles.get("file-box")?.capabilities, FULL_SHELL_CAPABILITIES);

  const binary = Uint8Array.from([0, 1, 2, 10, 13, 127, 128, 255]);
  const writeBinary = await host.writeBytes({ on: "file-box" }, "/virtual/blob.bin", binary);
  assert.equal(writeBinary.bytes, binary.length);
  assert.deepEqual([...await host.readBytes({ on: "file-box" }, "/virtual/blob.bin")], [...binary]);

  // Empty files commit on the request alone.
  await host.writeBytes({ on: "file-box" }, "/virtual/empty.bin", new Uint8Array(0));
  assert.equal(store.files.get("/virtual/empty.bin").length, 0);
  assert.equal((await host.readBytes({ on: "file-box" }, "/virtual/empty.bin")).length, 0);

  // More than one chunk.
  const big = crypto.randomBytes(150 * 1024);
  await host.writeBytes({ on: "file-box" }, "/virtual/big.bin", big);
  assert.deepEqual(store.files.get("/virtual/big.bin"), big);

  await host.write({ on: "file-box" }, "/virtual/text.txt", "alpha\nbeta\n");
  assert.equal((await host.read({ on: "file-box" }, "/virtual/text.txt")).text, "alpha\nbeta\n");
  const patched = await host.patch({ on: "file-box" }, `*** Begin Patch\n*** Update File: /virtual/text.txt\n@@\n-alpha\n+ALPHA\n beta\n*** End Patch`);
  assert.equal(patched.modified.length, 1);
  assert.equal((await host.read({ on: "file-box" }, "/virtual/text.txt")).text, "ALPHA\nbeta\n");
  await assert.rejects(() => host.readBytes({ on: "file-box" }, "/virtual/missing.bin"), /file not found/i);

  assert.equal(methods.includes("shell.open"), false);
  assert.ok(methods.includes("file.write"));
  assert.ok(methods.includes("file.read"));

  remote.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "file-box"));
});

test("HostLink file reads check the announced size, and remote errors map to Host errors", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  let remote = null;
  t.after(() => { remote?.close(); void server.close(); });
  remote = await connectFakeHostLinkRemote({
    port: server.port,
    hello: shellHello("odd-box"),
    onRequest(message, link) {
      const { id, method, params } = message;
      if (method === "file.read" && params.path === "/short") {
        link.bytes(2, id, "abc");
        link.result(id, { size: 5 });
      } else if (method === "file.write") {
        link.error(id, 3, "disk full");
      }
    },
  });
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "odd-box"));
  const host = createHostApi("host-link-file-error-test-flow");
  t.after(async () => { await host.close(); });
  await assert.rejects(() => host.readBytes({ on: "odd-box" }, "/short"), /announced 5 bytes but delivered 3/);
  await assert.rejects(() => host.writeBytes({ on: "odd-box" }, "/x", Buffer.from("hello")), /disk full/);
});

test("HostLink transfer progress belongs only to the initiating call", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  let remote = null;
  t.after(() => { remote?.close(); void server.close(); });

  const received = new Map();
  remote = await connectFakeHostLinkRemote({
    port: server.port,
    hello: shellHello("slow-box"),
    onRequest(message) {
      if (message.method === "file.write") received.set(message.id, { size: message.params.size, bytes: 0 });
    },
    onBinary(kind, channel, payload) {
      const state = received.get(channel);
      if (state) state.bytes += payload.length;
    },
  });

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "slow-box"));
  const host = createHostApi("host-link-transfer-visibility-test-flow");
  t.after(async () => { await host.close(); });
  assert.equal(host.profiles.get("slow-box").transfers, undefined);

  const body = Buffer.alloc(200 * 1024, 7);
  const flow = "host-link-transfer-visibility-test-flow";
  host.ns.body = body;
  const receipt = await runHostEdit('await host.writeBytes({ on: "slow-box" }, "/virtual/big.bin", host.ns.body)', { id: flow, timeoutMs: 10 });
  const [id] = await waitFor(() => [...received].find(([, state]) => state.bytes === body.length));

  const [transfer] = host.profiles.get("slow-box").transfers;
  assert.equal(transfer.direction, "write");
  assert.equal(transfer.path, "/virtual/big.bin");
  assert.equal(transfer.bytes, body.length);
  assert.equal(transfer.totalBytes, body.length);
  assert.match(describeActiveHostLinkTransfers(), /still in progress and were not cancelled: slow-box write \/virtual\/big\.bin/);

  const current = await runHostEdit(`return host.execution.get("${receipt.execution.id}")`, { id: flow });
  assert.match(current.value.trace, /204800\/204800 bytes/);
  assert.doesNotMatch(JSON.stringify(receipt), /big\.bin/);
  const other = await runHostEdit("await new Promise(r => setTimeout(r, 60))", { timeoutMs: 5 });
  assert.doesNotMatch(JSON.stringify(other), /slow-box|big\.bin|204800/);
  remote.result(id, {});
  await runHostEdit(`return await host.execution.wait("${receipt.execution.id}")`, { id: flow });
  await runHostEdit(`await host.execution.wait("${other.execution.id}"); await host.close()`, { id: other.id });
  assert.equal(host.profiles.get("slow-box").transfers, undefined);
  assert.equal(describeActiveHostLinkTransfers(), "");
});

test("HostLink execution remotes map results, execution errors and late answers", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  const remotes = [];
  t.after(() => { for (const remote of remotes) remote.close(); void server.close(); });

  const cancelled = [];
  const held = [];
  const onRequest = (message, link) => {
    const { id, method, params } = message;
    if (method === "$/cancelRequest") { cancelled.push(params.id); return; }
    if (method !== "exec.run") return;
    if (params.source === "ok") link.result(id, { stdout: "out\n", stderr: "", value: 42 });
    else if (params.source === "throw") link.error(id, 1, "boom", { stdout: "partial\n", stderr: "warn\n", error: { name: "Error", message: "boom", stack: "Error: boom" } });
    else if (params.source === "bad") link.error(id, -32602, "source must be a string");
    else held.push({ id, link });
  };
  const hello = { profile: "exec-box", kind: "exec", language: "javascript" };
  remotes.push(await connectFakeHostLinkRemote({ port: server.port, hello, onRequest }));
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "exec-box"));
  const host = createHostApi("host-link-exec-map-test-flow");
  t.after(async () => { await host.close(); });
  assert.deepEqual(host.profiles.get("exec-box").capabilities, ["run", "console"]);

  const ok = await host.run({ on: "exec-box", timeoutMs: 3000 }, "ok");
  assert.equal(ok.status, 0);
  assert.equal(ok.value, 42);
  assert.equal(ok.stdout, "out\n");

  const thrown = await host.run({ on: "exec-box", timeoutMs: 3000 }, "throw");
  assert.equal(thrown.status, 1);
  assert.equal(thrown.stdout, "partial\n");
  assert.equal(thrown.stderr, "warn\n");
  assert.equal(thrown.error?.message, "boom");

  const bad = await host.run({ on: "exec-box", timeoutMs: 3000 }, "bad");
  assert.notEqual(bad.status, 0);
  assert.match(JSON.stringify(bad), /source must be a string/);

  // A timed-out run is cancelled; its late answer is dropped.
  const late = await host.run({ on: "exec-box", timeoutMs: 200 }, "hold");
  assert.notEqual(late.status, 0);
  await waitFor(() => cancelled.length === 1);
  const [stale] = held.splice(0);
  assert.equal(cancelled[0], stale.id);
  stale.link.result(stale.id, { stdout: "too late", stderr: "", value: 1 });
  const after = await host.run({ on: "exec-box", timeoutMs: 3000 }, "ok");
  assert.equal(after.value, 42);

  // A run pending when its connection is replaced fails; the new connection serves the next run.
  const pendingRun = host.run({ on: "exec-box", timeoutMs: 3000 }, "hold");
  await waitFor(() => held.length === 1);
  remotes.push(await connectFakeHostLinkRemote({ port: server.port, hello, onRequest }));
  const interrupted = await pendingRun;
  assert.notEqual(interrupted.status, 0);
  const fresh = await host.run({ on: "exec-box", timeoutMs: 3000 }, "ok");
  assert.equal(fresh.value, 42);
});

test("HostLink HTTP long-poll execution transport routes an interactive profile", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  const bootstrap = await httpRequest({
    port: server.port,
    path: "/host-link/exec.wl?profile=wolfram-http-test",
    headers: { "x-forwarded-proto": "https", "x-forwarded-host": "tools.example" },
  });
  assert.equal(bootstrap.status, 200);
  assert.equal(bootstrap.headers["cache-control"], "no-store");
  assert.match(bootstrap.text, /https:\/\/tools\.example\/host-link\/exec-http/);
  assert.match(bootstrap.text, /URLSubmit/);
  assert.match(bootstrap.text, /laneCount = 4/);
  assert.match(bootstrap.text, /HostLink-Session/);

  const exec = execHttp(server.port);
  const refused = await exec(null, execHello("bad name"));
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, -32602);

  const registered = await exec(null, execHello("wolfram-http-test"));
  assert.equal(registered.status, 200);
  const session = registered.body.result.session;
  assert.match(session, /^hs[0-9a-f]+$/);
  assert.equal(registered.headers["hostlink-session"], session);

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "wolfram-http-test"));
  const host = createHostApi("host-link-http-exec-test-flow");
  t.after(async () => { await host.close(); });
  const listed = host.profiles.get("wolfram-http-test");
  assert.equal(listed?.kind, "interactive");
  assert.equal(listed?.language, "wolfram");
  assert.deepEqual(listed?.capabilities, ["run", "console"]);

  const runPromise = host.run({ on: "wolfram-http-test", timeoutMs: 3000 }, "40 + 2");
  const poll = await exec(session, "");
  assert.equal(poll.status, 200);
  assert.equal(poll.body.method, "exec.run");
  assert.deepEqual(poll.body.params, { source: "40 + 2" });

  const nextPoll = exec(session, { jsonrpc: "2.0", id: poll.body.id, result: { stdout: "42\n", stderr: "", value: 42 } });
  const result = await runPromise;
  assert.equal(result.status, 0);
  assert.equal(result.value, 42);
  assert.equal(result.stdout, "42\n");

  const errorRun = host.run({ on: "wolfram-http-test", timeoutMs: 3000 }, "1/0");
  const errorPoll = await nextPoll;
  assert.equal(errorPoll.body.params.source, "1/0");
  const afterError = exec(session, { jsonrpc: "2.0", id: errorPoll.body.id, error: { code: 1, message: "Power::infy", data: { stdout: "", stderr: "Power::infy\n" } } });
  const errored = await errorRun;
  assert.equal(errored.status, 1);
  assert.equal(errored.stderr, "Power::infy\n");

  const closed = await exec(session, undefined, "DELETE");
  assert.equal(closed.status, 204);
  const trailingPoll = await afterError;
  assert.equal(trailingPoll.status, 410);
  assert.deepEqual(trailingPoll.body, { reason: "closed" });
  // Later polls on the closed session also stop the remote for good.
  assert.equal((await exec(session, "")).status, 410);
  // An unknown session (expired, or a restarted server) may register again.
  assert.equal((await exec("hs00", "")).status, 404);
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "wolfram-http-test"));
});

test("HostLink HTTP execution: a newer registration replaces the session for good", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());
  const exec = execHttp(server.port);
  const first = (await exec(null, execHello("wl-replace"))).body.result.session;
  const waiting = exec(first, "");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = (await exec(null, execHello("wl-replace"))).body.result.session;
  assert.notEqual(first, second);
  const answered = await waiting;
  assert.equal(answered.status, 410);
  assert.deepEqual(answered.body, { reason: "replaced" });
  assert.equal((await exec(first, "")).status, 410);
  assert.equal((await exec(second, undefined, "DELETE")).status, 204);
});

test("HostLink HTTP execution: a server restart answers waiting polls 404, not 410", async () => {
  const server = await startHostLinkServer({ port: 0 });
  const exec = execHttp(server.port);
  const session = (await exec(null, execHello("wl-restart"))).body.result.session;
  const waiting = exec(session, "");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const closing = server.close();
  const answered = await waiting;
  await closing;
  assert.equal(answered.status, 404);
});

test("HostLink HTTP execution transport can service multiple concurrent poll waiters", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());
  const exec = execHttp(server.port);

  const session = (await exec(null, execHello("http-mux-test"))).body.result.session;
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "http-mux-test"));
  const host = createHostApi("host-link-http-mux-test-flow");
  t.after(async () => { await host.close(); });

  const pollA = exec(session, "");
  const pollB = exec(session, "");
  await new Promise((resolve) => setTimeout(resolve, 20));

  const runA = host.run({ on: "http-mux-test", timeoutMs: 3000 }, "alpha");
  const runB = host.run({ on: "http-mux-test", timeoutMs: 3000 }, "beta");
  const requests = (await Promise.all([pollA, pollB])).map((delivery) => delivery.body);
  assert.deepEqual(requests.map((request) => request.params.source).sort(), ["alpha", "beta"]);
  assert.equal(new Set(requests.map((request) => request.id)).size, 2);

  const resultPosts = requests.map((request) => exec(session, {
    jsonrpc: "2.0",
    id: request.id,
    result: { stdout: `${request.params.source}-done\n`, stderr: "", value: `${request.params.source}-done` },
  }));
  const [resultA, resultB] = await Promise.all([runA, runB]);
  assert.deepEqual([resultA.value, resultB.value].sort(), ["alpha-done", "beta-done"]);

  assert.equal((await exec(session, undefined, "DELETE")).status, 204);
  const trailing = await Promise.all(resultPosts);
  assert.deepEqual(trailing.map((response) => response.status), [410, 410]);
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

  const jsOrder = [];
  const slowJs = host.run({ on: "page-js", timeoutMs: 3000 }, "(async () => { await new Promise(r => setTimeout(r, 120)); return 'slow-js'; })()").then((result) => {
    jsOrder.push("slow");
    return result;
  });
  const fastJs = host.run({ on: "page-js", timeoutMs: 3000 }, "(async () => { await new Promise(r => setTimeout(r, 10)); return 'fast-js'; })()").then((result) => {
    jsOrder.push("fast");
    return result;
  });
  const [slowJsResult, fastJsResult] = await Promise.all([slowJs, fastJs]);
  assert.equal(slowJsResult.value, "slow-js");
  assert.equal(fastJsResult.value, "fast-js");
  assert.deepEqual(jsOrder, ["fast", "slow"]);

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

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
  const imageResult = await host.run({ on: "python-js-test", timeoutMs: 3000 }, [
    "import base64, io",
    "png = base64.b64decode(" + JSON.stringify(png.toString("base64")) + ")",
    "class ImageWrapper:",
    "    pass",
    "__hostlink__.register_serializer(ImageWrapper, lambda value: png)",
    "{'text': 'image result', 'images': [png, bytearray(png), memoryview(png), io.BytesIO(png), ImageWrapper()], 'ordinary': b'hello'}",
  ].join("\n"));
  assert.equal(imageResult.status, 0, imageResult.stderr);
  assert.equal(imageResult.value.text, "image result");
  for (const image of imageResult.value.images) {
    assert.equal(image.type, "image");
    assert.equal(image.mimeType, "image/png");
    assert.equal(image.bytes, png.length);
    assert.deepEqual(Buffer.from(image.data, "base64"), png);
  }
  assert.equal(imageResult.value.ordinary.preview, "aGVsbG8=");
  assert.doesNotMatch(imageResult.stdout, /iVBORw0KGgo/);
  assert.match(imageResult.stdout, /image\/png/);
  const pillow = await host.run({ on: "python-js-test", timeoutMs: 3000 }, [
    "try:",
    "    from PIL import Image",
    "except ImportError:",
    "    Image = None",
    "Image.new('RGB', (2, 2), 'red') if Image else None",
  ].join("\n"));
  assert.equal(pillow.status, 0, pillow.stderr);
  if (pillow.value !== null) {
    assert.equal(pillow.value.mimeType, "image/png");
    assert.deepEqual(Buffer.from(pillow.value.data, "base64").subarray(0, 8), png.subarray(0, 8));
    assert.doesNotMatch(pillow.stdout, /iVBORw0KGgo/);
  }
  const oversized = await host.run({ on: "python-js-test", timeoutMs: 10000 }, "png + bytes(7 * 1024 * 1024)");
  assert.equal(oversized.status, 1);
  assert.match(oversized.error.message, /message size limit/);
  const afterOversized = await host.run({ on: "python-js-test", timeoutMs: 3000 }, "hidden_value");
  assert.equal(afterOversized.value, 40);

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

  const pythonOrder = [];
  const slowPython = host.run({ on: "python-js-test", timeoutMs: 3000 }, "import time\ntime.sleep(0.15)\n'slow-python'").then((result) => {
    pythonOrder.push("slow");
    return result;
  });
  const fastPython = host.run({ on: "python-js-test", timeoutMs: 3000 }, "import time\ntime.sleep(0.01)\n'fast-python'").then((result) => {
    pythonOrder.push("fast");
    return result;
  });
  const [slowPythonResult, fastPythonResult] = await Promise.all([slowPython, fastPython]);
  assert.equal(slowPythonResult.value, "slow-python", childStderr);
  assert.equal(fastPythonResult.value, "fast-python", childStderr);
  assert.deepEqual(pythonOrder, ["fast", "slow"]);

  const printedSlow = host.run({ on: "python-js-test", timeoutMs: 3000 }, "import time\nprint('slow-out-1')\ntime.sleep(0.08)\nprint('slow-out-2')\n'slow-print'");
  const printedFast = host.run({ on: "python-js-test", timeoutMs: 3000 }, "import time\nprint('fast-out-1')\ntime.sleep(0.01)\nprint('fast-out-2')\n'fast-print'");
  const [printedSlowResult, printedFastResult] = await Promise.all([printedSlow, printedFast]);
  assert.match(printedSlowResult.stdout, /slow-out-1/);
  assert.match(printedSlowResult.stdout, /slow-out-2/);
  assert.doesNotMatch(printedSlowResult.stdout, /fast-out/);
  assert.match(printedFastResult.stdout, /fast-out-1/);
  assert.match(printedFastResult.stdout, /fast-out-2/);
  assert.doesNotMatch(printedFastResult.stdout, /slow-out/);
  await repl.close();
});


test("Windows PowerShell bootstrap connects with ClientWebSocket", { skip: process.platform !== "win32" }, async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-pwsh-"));
  const scriptPath = path.join(dir, "connect.ps1");
  let child = null;
  let host = null;
  let replacement = null;
  t.after(() => {
    try { if (child && !child.killed) child.kill(); } catch {}
    try { replacement?.close(); } catch {}
    if (host) void host.close();
    void fsp.rm(dir, { recursive: true, force: true });
    void server.close();
  });
  const script = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/host-link/connect.ps1" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve(text));
    }).once("error", reject);
  });
  await fsp.writeFile(scriptPath, script, "utf8");
  child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "win-ws"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let childStderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { childStderr += chunk; });
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "win-ws"), { timeoutMs: 6000 });
  host = createHostApi("host-link-pwsh-test-flow");
  const order = [];
  const slow = host.run({ on: "win-ws", timeoutMs: 4000 }, "Start-Sleep -Milliseconds 250; Write-Output slow").then((result) => {
    order.push("slow");
    return result;
  });
  const fast = host.run({ on: "win-ws", timeoutMs: 4000 }, "Start-Sleep -Milliseconds 20; Write-Output fast").then((result) => {
    order.push("fast");
    return result;
  });
  const [slowResult, fastResult] = await Promise.all([slow, fast]);
  assert.equal(slowResult.status, 0, childStderr);
  assert.equal(fastResult.status, 0, childStderr);
  assert.match(slowResult.stdout, /slow/);
  assert.match(fastResult.stdout, /fast/);
  assert.deepEqual(order, ["fast", "slow"]);
  const listed = host.profiles.get("win-ws");
  assert.deepEqual(listed?.capabilities, ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"]);
  const binaryPath = path.join(dir, "roundtrip.bin");
  const binary = Uint8Array.from([0, 1, 2, 10, 13, 127, 128, 255]);
  const write = await host.writeBytes({ on: "win-ws" }, binaryPath, binary);
  assert.equal(write.bytes, binary.length, childStderr);
  assert.deepEqual([...await host.readBytes({ on: "win-ws" }, binaryPath)], [...binary], childStderr);
  assert.deepEqual([...await fsp.readFile(binaryPath)], [...binary], childStderr);

  const treePidPath = path.join(dir, "tree-child.pid");
  const escapedTreePidPath = treePidPath.replaceAll("'", "''");
  // Long enough for a loaded machine to start the nested powershell.exe and
  // write its pid before the deliberate timeout (the child sleeps 30 s).
  const treeResult = await host.run(
    { on: "win-ws", timeoutMs: 6000, maxOutputChars: 4000 },
    `$child = Start-Process powershell.exe -PassThru -WindowStyle Hidden -ArgumentList '-NoLogo','-NoProfile','-Command','Start-Sleep -Seconds 30'; Set-Content -LiteralPath '${escapedTreePidPath}' -NoNewline -Value $child.Id; Wait-Process -Id $child.Id`,
  );
  assert.equal(treeResult.error?.code, "HOST_COMMAND_TIMEOUT", childStderr);
  await waitFor(async () => {
    try { return (await fsp.readFile(treePidPath, "utf8")).trim(); }
    catch { return ""; }
  }, { timeoutMs: 3000 });
  const childPid = Number((await fsp.readFile(treePidPath, "utf8")).trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0, childStderr);
  await waitFor(() => !processExists(childPid), { timeoutMs: 3000 });

  const normalPidPath = path.join(dir, "normal-child.pid");
  const escapedNormalPidPath = normalPidPath.replaceAll("'", "''");
  const normalResult = await host.run(
    { on: "win-ws", timeoutMs: 4000, maxOutputChars: 4000 },
    `$child = Start-Process powershell.exe -PassThru -WindowStyle Hidden -ArgumentList '-NoLogo','-NoProfile','-Command','Start-Sleep -Seconds 30'; Set-Content -LiteralPath '${escapedNormalPidPath}' -NoNewline -Value $child.Id; Write-Output normal-done`,
  );
  assert.equal(normalResult.status, 0, childStderr);
  assert.match(normalResult.stdout, /normal-done/);
  await waitFor(async () => {
    try { return (await fsp.readFile(normalPidPath, "utf8")).trim(); }
    catch { return ""; }
  }, { timeoutMs: 3000 });
  const normalPid = Number((await fsp.readFile(normalPidPath, "utf8")).trim());
  assert.ok(Number.isInteger(normalPid) && normalPid > 0, childStderr);
  await waitFor(() => !processExists(normalPid), { timeoutMs: 3000 });

  replacement = await connectFakeHostLinkRemote({ port: server.port, hello: { profile: "win-ws", kind: "shell", shell: "pwsh" } });
  await waitFor(() => child.exitCode !== null, { timeoutMs: 5000 });
  assert.equal(child.exitCode, 0, childStderr);
  assert.ok(host.profiles.get("win-ws")?.connected);

  await host.close();
  host = null;
  replacement.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "win-ws"), { timeoutMs: 4000 });
  await fsp.rm(dir, { recursive: true, force: true });
  void server.close();
});

test("POSIX HostLink bootstrap kills the whole stream process group on cancellation", { skip: process.platform === "win32" }, async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-posix-tree-"));
  const scriptPath = path.join(dir, "connect.sh");
  let child = null;
  let host = null;
  t.after(() => {
    try { if (child && !child.killed) child.kill(); } catch {}
    if (host) void host.close();
    void fsp.rm(dir, { recursive: true, force: true });
    void server.close();
  });
  const script = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/host-link/connect.sh" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve(text));
    }).once("error", reject);
  });
  await fsp.writeFile(scriptPath, script, { encoding: "utf8", mode: 0o700 });
  child = spawn("sh", [scriptPath, "posix-tree"], { stdio: ["ignore", "pipe", "pipe"] });
  let childStderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { childStderr += chunk; });
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "posix-tree"), { timeoutMs: 6000 });
  host = createHostApi("host-link-posix-tree-test-flow");
  const treePidPath = path.join(dir, "tree-child.pid");
  const quotedTreePidPath = `'${treePidPath.replaceAll("'", "'\"'\"'")}'`;
  const result = await host.run(
    { on: "posix-tree", timeoutMs: 1000, maxOutputChars: 4000 },
    `sleep 30 & child=$!; printf '%s' "$child" > ${quotedTreePidPath}; wait "$child"`,
  );
  assert.equal(result.error?.code, "HOST_COMMAND_TIMEOUT", childStderr);
  await waitFor(async () => {
    try { return (await fsp.readFile(treePidPath, "utf8")).trim(); }
    catch { return ""; }
  }, { timeoutMs: 3000 });
  const childPid = Number((await fsp.readFile(treePidPath, "utf8")).trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0, childStderr);
  await waitFor(() => !processExists(childPid), { timeoutMs: 3000 });

  const normalPidPath = path.join(dir, "normal-child.pid");
  const quotedNormalPidPath = `'${normalPidPath.replaceAll("'", "'\"'\"'")}'`;
  const normalResult = await host.run(
    { on: "posix-tree", timeoutMs: 4000, maxOutputChars: 4000 },
    `sleep 30 & child=$!; printf '%s' "$child" > ${quotedNormalPidPath}; printf 'normal-done\\n'`,
  );
  assert.equal(normalResult.status, 0, childStderr);
  assert.match(normalResult.stdout, /normal-done/);
  await waitFor(async () => {
    try { return (await fsp.readFile(normalPidPath, "utf8")).trim(); }
    catch { return ""; }
  }, { timeoutMs: 3000 });
  const normalPid = Number((await fsp.readFile(normalPidPath, "utf8")).trim());
  assert.ok(Number.isInteger(normalPid) && normalPid > 0, childStderr);
  await waitFor(() => !processExists(normalPid), { timeoutMs: 3000 });
});

test("interactive bootstraps and HTTP execution can be read cross-origin from a page console", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());
  const request = (method, requestPath, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.port, method, path: requestPath, headers: { origin: "https://outlook.office.com", ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res));
    });
    req.once("error", reject);
    req.end();
  });
  const js = await request("GET", "/host-link/exec.js?profile=page-js");
  assert.equal(js.statusCode, 200);
  assert.equal(js.headers["access-control-allow-origin"], "*");
  const preflight = await request("OPTIONS", "/host-link/exec-http", { "access-control-request-method": "DELETE", "access-control-request-headers": "content-type, hostlink-session" });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "*");
  assert.match(preflight.headers["access-control-allow-methods"], /POST/);
  assert.match(preflight.headers["access-control-allow-methods"], /DELETE/);
  assert.match(preflight.headers["access-control-allow-headers"], /content-type/);
  assert.match(preflight.headers["access-control-allow-headers"], /hostlink-session/);
  // Shell bootstraps are downloaded, not read by pages: no CORS for them.
  const shell = await request("GET", "/host-link/connect.sh");
  assert.equal(shell.headers["access-control-allow-origin"], undefined);
});
