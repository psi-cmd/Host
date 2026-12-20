import "../testing/host-link-test-env.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startHostLinkServer } from "./server.mjs";
import { listConnectedProfiles } from "../runtime.mjs";
import { connectFakeHostLinkRemote } from "../testing/fake-host-link-remote.mjs";

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("timed out waiting for heartbeat condition");
}

function maskedHello(name) {
  const data = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hostlink.hello", params: { profile: name, kind: "shell", shell: "sh" } }));
  assert.ok(data.length < 126);
  const mask = crypto.randomBytes(4);
  const body = Buffer.from(data);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
  return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, body]);
}

test("HostLink retires a registered WebSocket profile after three unanswered Pings", async (t) => {
  const server = await startHostLinkServer({ port: 0, heartbeatIntervalMs: 60 });
  t.after(() => server.close());
  const socket = net.connect(server.port, "127.0.0.1");
  t.after(() => socket.destroy());
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(
    "GET /host-link/connect HTTP/1.1\r\n" +
    `Host: 127.0.0.1:${server.port}\r\n` +
    "Connection: Upgrade\r\nUpgrade: websocket\r\n" +
    `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
    "Sec-WebSocket-Protocol: hostlink.v2\r\n" +
    "Sec-WebSocket-Version: 13\r\n\r\n",
  );
  const response = await new Promise((resolve, reject) => {
    socket.once("data", resolve);
    socket.once("error", reject);
  });
  assert.match(response.toString(), /101 Switching Protocols/);
  // This deliberately minimal peer reads the Ping frames but never replies.
  socket.write(maskedHello("silent-heartbeat"));
  await waitFor(() => listConnectedProfiles().some((p) => p.on === "silent-heartbeat"));
  await waitFor(() => !listConnectedProfiles().some((p) => p.on === "silent-heartbeat"));
  // The server closes the connection; the client socket is destroyed once it
  // has processed that close, which can lag the profile retirement.
  await waitFor(() => socket.destroyed);
});

test("HostLink keeps a healthy WebSocket profile while Pong replies arrive", async (t) => {
  const server = await startHostLinkServer({ port: 0, heartbeatIntervalMs: 60 });
  t.after(() => server.close());
  // The ws client answers Pings with Pongs on its own.
  const remote = await connectFakeHostLinkRemote({ port: server.port, hello: { profile: "healthy-heartbeat", kind: "shell", shell: "sh" } });
  t.after(() => remote.close());
  await waitFor(() => listConnectedProfiles().some((p) => p.on === "healthy-heartbeat"));
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.ok(listConnectedProfiles().some((p) => p.on === "healthy-heartbeat"));
});

test("Python HostLink client detects unanswered Pong and exits for shell retry", async (t) => {
  const python = ["python3", "python"].find((name) => spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0);
  if (!python) return t.skip("Python 3 is unavailable");
  const server = http.createServer();
  let upgrades = 0;
  server.on("upgrade", (req, socket) => {
    upgrades += 1;
    const accept = crypto.createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: hostlink.v2\r\n\r\n`);
    // Blackhole: do not acknowledge any WebSocket Ping frames.
    socket.on("data", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const clientPath = fileURLToPath(new URL("./scripts/websocket-bridge.py", import.meta.url));
  const child = spawn(python, [clientPath, `ws://127.0.0.1:${server.address().port}/host-link/connect`, "ping-timeout"], {
    env: { ...process.env, HOSTLINK_HEARTBEAT_SECONDS: "0.06" },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  t.after(() => { if (!child.killed) child.kill(); });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk.toString(); });
  const result = await Promise.race([
    new Promise((resolve) => child.once("exit", (code) => resolve(code))),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Python heartbeat did not terminate stale connection (upgrades=${upgrades}, pid=${child.pid}, errors=${errors})`)), 3000)),
  ]);
  assert.equal(upgrades, 1);
  assert.equal(result, 0, errors);
  assert.match(errors, /three unanswered Pings/);
});
