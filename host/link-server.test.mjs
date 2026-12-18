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
import { describeActiveHostLinkTransfers } from "./profiles/hostlink.mjs";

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
  const fakeNativeX64 = Buffer.from("fake-darwin-x86_64-helper\n");
  const staleNative = Buffer.from("stale-pre-multiplex-helper\n");
  await fsp.writeFile(path.join(nativeDir, "darwin-arm64.v3"), fakeNative);
  await fsp.writeFile(path.join(nativeDir, "darwin-x86_64.v3"), fakeNativeX64);
  await fsp.writeFile(path.join(nativeDir, "darwin-x86_64"), staleNative);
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
  assert.match(body, /HOSTLINK\/1 SHELL \$Profile pwsh/);
  assert.match(body, /single-owner-v1/);

  const shell = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/host-link/connect.sh" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve(text));
    }).once("error", reject);
  });
  assert.match(shell, /command -v python3/);
  assert.match(shell, /import json/);
  assert.match(shell, /HOSTLINK\/1 SHELL %s sh/);
  assert.match(shell, /single-owner-v1/);
  assert.match(shell, /HOSTLINK_STATUS.*75/);
  assert.match(shell, /Sec-WebSocket-Key/);
  assert.match(shell, /Darwin:arm64\) NATIVE_TARGET=darwin-arm64/);
  assert.match(shell, /Darwin:x86_64\) NATIVE_TARGET=darwin-x86_64/);
  assert.match(shell, new RegExp(`127\\.0\\.0\\.1:${server.port}/host-link/bin/darwin-arm64`));
  assert.match(shell, new RegExp(`127\\.0\\.0\\.1:${server.port}/host-link/bin/darwin-x86_64`));
  assert.match(shell, new RegExp(crypto.createHash("sha256").update(fakeNative).digest("hex")));
  assert.match(shell, new RegExp(crypto.createHash("sha256").update(fakeNativeX64).digest("hex")));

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

  const downloadedX64 = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/host-link/bin/darwin-x86_64" }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).once("error", reject);
  });
  assert.equal(downloadedX64.status, 200);
  assert.equal(downloadedX64.headers["x-hostlink-sha256"], crypto.createHash("sha256").update(fakeNativeX64).digest("hex"));
  assert.deepEqual(downloadedX64.body, fakeNativeX64);
});

test("HostLink rejects the retired CONNECT handshake", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  const remote = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  remote.binaryType = "arraybuffer";
  await waitWebSocketOpen(remote);
  const closed = new Promise((resolve) => remote.addEventListener("close", resolve, { once: true }));
  remote.send(new TextEncoder().encode("HOSTLINK/1 CONNECT lab-box sh\n"));
  t.after(() => remote.close());

  await closed;
  assert.equal(listConnectedProfiles().some((row) => row.on === "lab-box"), false);
});

test("HostLink SHELL multiplexes independent logical streams on one connection", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  let remote = null;
  let slowProxy = null;
  let fastProxy = null;
  t.after(() => {
    slowProxy?.socket.destroy();
    fastProxy?.socket.destroy();
    try { remote?.close(); } catch {}
    void server.close();
  });

  remote = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  remote.binaryType = "arraybuffer";
  await waitWebSocketOpen(remote);
  remote.send("HOSTLINK/1 SHELL mux-box sh\n");

  let receiveBuffer = "";
  remote.addEventListener("message", (event) => {
    receiveBuffer += typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
    while (receiveBuffer.includes("\n")) {
      const index = receiveBuffer.indexOf("\n");
      const line = receiveBuffer.slice(0, index).trim();
      receiveBuffer = receiveBuffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const id = String(message.id || "");
      if (message.type !== "stream.data") continue;
      const input = Buffer.from(message.data, "base64").toString("utf8");
      const slow = input.includes("slow-command");
      setTimeout(() => {
        const output = `${slow ? "slow" : "fast"}-remote`;
        remote.send(`${JSON.stringify({ type: "stream.data", id, data: Buffer.from(output).toString("base64") })}\n`);
      }, slow ? 120 : 10);
    }
  });

  const muxProfile = await waitFor(() => listConnectedProfiles().find((row) => row.on === "mux-box"));
  assert.deepEqual(muxProfile.capabilities, ["run", "console", "write", "replace", "patch"]);

  const openProxy = () => new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: server.port,
      path: "/__host-link/open?profile=mux-box",
      headers: { connection: "Upgrade", upgrade: "hostlink" },
    });
    req.once("upgrade", (_res, socket, head) => {
      let pending = Buffer.from(head || Buffer.alloc(0));
      const finish = () => {
        const newline = pending.indexOf(0x0a);
        if (newline < 0) return false;
        const ready = pending.subarray(0, newline).toString("utf8").replace(/\r$/, "");
        const rest = pending.subarray(newline + 1);
        socket.off("data", onData);
        assert.equal(ready, "HOSTLINK/1 READY sh");
        resolve({ socket, rest });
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

  [slowProxy, fastProxy] = await Promise.all([openProxy(), openProxy()]);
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
  const [slowText, fastText] = await Promise.all([slowResult, fastResult]);
  assert.match(slowText, /slow-remote/);
  assert.match(fastText, /fast-remote/);
  assert.deepEqual(order, ["fast", "slow"]);

  slowProxy.socket.destroy();
  fastProxy.socket.destroy();
  remote.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "mux-box"));
});

test("HostLink newer same-name message shell permanently replaces the older connection", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  let first = null;
  let second = null;
  let legacy = null;
  t.after(() => {
    try { first?.close(); } catch {}
    try { second?.close(); } catch {}
    try { legacy?.close(); } catch {}
    void server.close();
  });

  first = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  first.binaryType = "arraybuffer";
  await waitWebSocketOpen(first);
  first.send("HOSTLINK/1 SHELL replace-box sh files-v1 single-owner-v1\n");
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "replace-box"));

  let firstBuffer = "";
  const replaced = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for control.replaced")), 3000);
    first.addEventListener("message", (event) => {
      firstBuffer += typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
      while (firstBuffer.includes("\n")) {
        const index = firstBuffer.indexOf("\n");
        const line = firstBuffer.slice(0, index).trim();
        firstBuffer = firstBuffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.type !== "control.replaced") continue;
        clearTimeout(timer);
        resolve(message);
        return;
      }
    });
  });
  const firstClosed = new Promise((resolve) => first.addEventListener("close", resolve, { once: true }));

  second = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  second.binaryType = "arraybuffer";
  await waitWebSocketOpen(second);
  second.send("HOSTLINK/1 SHELL replace-box sh files-v1 single-owner-v1\n");

  assert.deepEqual(await replaced, { type: "control.replaced", profile: "replace-box" });
  await Promise.race([
    firstClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("replaced connection did not close")), 3000)),
  ]);
  const listed = await waitFor(() => listConnectedProfiles().find((row) => row.on === "replace-box"));
  assert.deepEqual(listed.capabilities, ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"]);

  legacy = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  await waitWebSocketOpen(legacy);
  const legacyClosed = new Promise((resolve) => legacy.addEventListener("close", resolve, { once: true }));
  legacy.send("HOSTLINK/1 SHELL replace-box sh files-v1\n");
  await Promise.race([
    legacyClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("legacy reconnect was not rejected")), 3000)),
  ]);
  assert.ok(listConnectedProfiles().some((row) => row.on === "replace-box"));

  second.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "replace-box"));
});

test("HostLink message shell file RPC transfers exact bytes without shell source", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  let remote = null;
  t.after(() => {
    try { remote?.close(); } catch {}
    void server.close();
  });

  const files = new Map();
  const writes = new Map();
  const seenTypes = [];
  remote = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  remote.binaryType = "arraybuffer";
  await waitWebSocketOpen(remote);
  remote.send("HOSTLINK/1 SHELL file-box sh files-v1\n");

  let receiveBuffer = "";
  remote.addEventListener("message", (event) => {
    receiveBuffer += typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
    while (receiveBuffer.includes("\n")) {
      const index = receiveBuffer.indexOf("\n");
      const line = receiveBuffer.slice(0, index).trim();
      receiveBuffer = receiveBuffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const id = String(message.id || "");
      seenTypes.push(message.type);
      const send = (value) => remote.send(`${JSON.stringify(value)}\n`);
      if (message.type === "file.write.open") {
        writes.set(id, { path: String(message.path), chunks: [] });
      } else if (message.type === "file.write.data") {
        writes.get(id)?.chunks.push(Buffer.from(String(message.data || ""), "base64"));
      } else if (message.type === "file.write.commit") {
        const state = writes.get(id);
        writes.delete(id);
        files.set(state.path, Buffer.concat(state.chunks));
        send({ type: "file.result", id, status: 0 });
      } else if (message.type === "file.read") {
        const bytes = files.get(String(message.path));
        if (!bytes) {
          send({ type: "file.result", id, status: 44, error: "file not found" });
        } else {
          for (let offset = 0; offset < bytes.length; offset += 3) {
            send({ type: "file.data", id, data: bytes.subarray(offset, offset + 3).toString("base64") });
          }
          send({ type: "file.result", id, status: 0 });
        }
      } else if (message.type === "file.remove") {
        files.delete(String(message.path));
        send({ type: "file.result", id, status: 0 });
      }
    }
  });

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "file-box"));
  const host = createHostApi("host-link-file-rpc-test-flow");
  t.after(async () => { await host.close(); });
  const listed = host.profiles.get("file-box");
  assert.deepEqual(listed?.capabilities, ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"]);

  const binary = Uint8Array.from([0, 1, 2, 10, 13, 127, 128, 255]);
  const writeBinary = await host.writeBytes({ on: "file-box" }, "/virtual/blob.bin", binary);
  assert.equal(writeBinary.bytes, binary.length);
  assert.deepEqual([...await host.readBytes({ on: "file-box" }, "/virtual/blob.bin")], [...binary]);

  await host.write({ on: "file-box" }, "/virtual/text.txt", "alpha\nbeta\n");
  const text = await host.read({ on: "file-box" }, "/virtual/text.txt");
  assert.equal(text.text, "alpha\nbeta\n");
  const patched = await host.patch({ on: "file-box" }, `*** Begin Patch\n*** Update File: /virtual/text.txt\n@@\n-alpha\n+ALPHA\n beta\n*** End Patch`);
  assert.equal(patched.modified.length, 1);
  assert.equal((await host.read({ on: "file-box" }, "/virtual/text.txt")).text, "ALPHA\nbeta\n");
  await assert.rejects(() => host.readBytes({ on: "file-box" }, "/virtual/missing.bin"), /file not found/i);

  assert.equal(seenTypes.some((type) => type.startsWith("stream.")), false);
  assert.ok(seenTypes.includes("file.write.data"));
  assert.ok(seenTypes.includes("file.read"));

  remote.close();
  await waitFor(() => !listConnectedProfiles().some((row) => row.on === "file-box"));
});

test("HostLink in-flight file transfers are listed and named in the apply deadline error", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  let remote = null;
  t.after(() => {
    try { remote?.close(); } catch {}
    void server.close();
  });

  const commits = [];
  remote = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  remote.binaryType = "arraybuffer";
  await waitWebSocketOpen(remote);
  remote.send("HOSTLINK/1 SHELL slow-box sh files-v1\n");
  let receiveBuffer = "";
  remote.addEventListener("message", (event) => {
    receiveBuffer += typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
    while (receiveBuffer.includes("\n")) {
      const index = receiveBuffer.indexOf("\n");
      const message = JSON.parse(receiveBuffer.slice(0, index));
      receiveBuffer = receiveBuffer.slice(index + 1);
      if (message.type === "file.write.commit") commits.push(String(message.id));
    }
  });

  await waitFor(() => listConnectedProfiles().find((row) => row.on === "slow-box"));
  const host = createHostApi("host-link-transfer-visibility-test-flow");
  t.after(async () => { await host.close(); });
  assert.equal(host.profiles.get("slow-box").transfers, undefined);

  const body = Buffer.alloc(200 * 1024, 7);
  const pending = host.writeBytes({ on: "slow-box" }, "/virtual/big.bin", body);
  await waitFor(() => commits.length === 1);

  const [transfer] = host.profiles.get("slow-box").transfers;
  assert.equal(transfer.direction, "write");
  assert.equal(transfer.path, "/virtual/big.bin");
  assert.equal(transfer.bytes, body.length);
  assert.equal(transfer.totalBytes, body.length);
  assert.match(describeActiveHostLinkTransfers(), /still in progress and were not cancelled: slow-box write \/virtual\/big\.bin/);

  remote.send(`${JSON.stringify({ type: "file.result", id: commits[0], status: 0 })}\n`);
  await pending;
  assert.equal(host.profiles.get("slow-box").transfers, undefined);
  assert.equal(describeActiveHostLinkTransfers(), "");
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
  assert.match(bootstrap.text, /laneCount = 4/);
  assert.match(bootstrap.text, /"pollLanes" -> laneCount/);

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

test("HostLink HTTP execution transport can service multiple concurrent poll waiters", async (t) => {
  const server = await startHostLinkServer({ port: 0 });
  t.after(() => server.close());

  const registered = await postJson({
    port: server.port,
    path: "/host-link/exec-http",
    body: { profile: "http-mux-test", language: "wolfram" },
  });
  const sessionId = registered.body.sessionId;
  await waitFor(() => listConnectedProfiles().find((row) => row.on === "http-mux-test"));
  const host = createHostApi("host-link-http-mux-test-flow");
  t.after(async () => { await host.close(); });

  const pollA = postJson({ port: server.port, path: "/host-link/exec-http", body: { sessionId } });
  const pollB = postJson({ port: server.port, path: "/host-link/exec-http", body: { sessionId } });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const runA = host.run({ on: "http-mux-test", timeoutMs: 3000 }, "alpha");
  const runB = host.run({ on: "http-mux-test", timeoutMs: 3000 }, "beta");
  const deliveries = await Promise.all([pollA, pollB]);
  const commands = deliveries.map((delivery) => delivery.body.command);
  assert.deepEqual(commands.map((command) => command.id).sort(), ["1", "2"]);
  assert.deepEqual(commands.map((command) => command.source).sort(), ["alpha", "beta"]);

  const resultPosts = commands.map((command) => postJson({
    port: server.port,
    path: "/host-link/exec-http",
    body: {
      sessionId,
      result: {
        type: "result",
        id: command.id,
        status: 0,
        stdout: `${command.source}-done\n`,
        stderr: "",
        value: `${command.source}-done`,
      },
    },
  }));
  const [resultA, resultB] = await Promise.all([runA, runB]);
  assert.deepEqual([resultA.value, resultB.value].sort(), ["alpha-done", "beta-done"]);

  const close = await postJson({
    port: server.port,
    path: "/host-link/exec-http",
    body: { sessionId, close: true },
  });
  assert.equal(close.status, 200);
  assert.equal(close.body.closed, true);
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

  replacement = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`);
  await waitWebSocketOpen(replacement);
  replacement.send("HOSTLINK/1 SHELL win-ws pwsh files-v1 single-owner-v1\n");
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
  const preflight = await request("OPTIONS", "/host-link/exec-http", { "access-control-request-method": "POST", "access-control-request-headers": "content-type" });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "*");
  assert.equal(preflight.headers["access-control-allow-methods"], "POST");
  assert.match(preflight.headers["access-control-allow-headers"], /content-type/);
  // Shell bootstraps are downloaded, not read by pages: no CORS for them.
  const shell = await request("GET", "/host-link/connect.sh");
  assert.equal(shell.headers["access-control-allow-origin"], undefined);
});
