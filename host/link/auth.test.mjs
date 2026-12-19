import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createHostLinkAuth, hostLinkAuthMode, normalizePairingCode } from "./auth.mjs";
import { startHostLinkServer } from "./server.mjs";
import { ensureLocalToken } from "../../shared/local-token.mjs";

// Every auth, sidecar and CLI in this file reads this token file.
const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), "hostlink-local-token-"));
process.on("exit", () => fs.rmSync(tokenDir, { recursive: true, force: true }));
process.env.HOST_LOCAL_TOKEN_FILE = path.join(tokenDir, "local-token");
const { token: localToken } = ensureLocalToken(process.env.HOST_LOCAL_TOKEN_FILE);

// Where a request comes from does not make it local; the token does.
const local = { headers: { authorization: `Bearer ${localToken}` }, socket: { remoteAddress: "198.51.100.4" } };
const forwarded = { headers: { "x-forwarded-for": "203.0.113.9, 127.0.0.1" }, socket: { remoteAddress: "127.0.0.1" } };

function tempDeviceFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostlink-auth-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "devices.json");
}

test("the mode follows HOST_LINK_PASSWORD and HOST_LINK_PAIRING", () => {
  assert.equal(hostLinkAuthMode({}), "pairing");
  assert.equal(hostLinkAuthMode({ HOST_LINK_PASSWORD: "x" }), "password");
  assert.equal(hostLinkAuthMode({ HOST_LINK_PASSWORD: "x", HOST_LINK_PAIRING: "false" }), "password");
  assert.equal(hostLinkAuthMode({ HOST_LINK_PAIRING: "false" }), "open");
});

test("only the local token makes a request local, never a loopback address", (t) => {
  const auth = createHostLinkAuth({ env: {}, deviceFile: tempDeviceFile(t) });
  assert.ok(auth.isLocal(local));
  assert.ok(auth.isLocal(forwarded, { localToken }));
  assert.ok(!auth.isLocal(forwarded));
  assert.ok(!auth.isLocal({ headers: {}, socket: { remoteAddress: "::1" } }));
  assert.ok(!auth.isLocal({ headers: { authorization: `Bearer hostlocal_${"A".repeat(43)}` }, socket: { remoteAddress: "127.0.0.1" } }));
  assert.equal(normalizePairingCode(" k7p-4qx "), "K7P4QX");
});

test("a hello with the local token needs nothing in any mode", async (t) => {
  for (const env of [{}, { HOST_LINK_PASSWORD: "pw" }]) {
    const auth = createHostLinkAuth({ env, deviceFile: tempDeviceFile(t) });
    assert.deepEqual(await auth.authorizeHello({ params: { profile: "lab" }, req: local }), {});
    assert.deepEqual(await auth.authorizeHello({ params: { profile: "lab", localToken }, req: forwarded }), {});
    assert.deepEqual(auth.authorizeHttpHello({ params: { profile: "lab", localToken }, req: forwarded }), {});
  }
});

test("password mode accepts the password and refuses anything else", async (t) => {
  const auth = createHostLinkAuth({ env: { HOST_LINK_PASSWORD: "correct horse" }, deviceFile: tempDeviceFile(t), failedPasswordDelayMs: 0 });
  assert.deepEqual(await auth.authorizeHello({ params: { profile: "lab", password: "correct horse" }, req: forwarded }), {});
  await assert.rejects(auth.authorizeHello({ params: { profile: "lab", password: "wrong" }, req: forwarded }), { reason: "password" });
  await assert.rejects(auth.authorizeHello({ params: { profile: "lab" }, req: forwarded }), { reason: "password" });
});

test("pairing waits for approval of the code, then the device key reconnects without one", async (t) => {
  const auth = createHostLinkAuth({ env: {}, deviceFile: tempDeviceFile(t) });
  let shown;
  const waiting = auth.authorizeHello({ params: { profile: "lab" }, req: forwarded, onPairing: (pairing) => { shown = pairing; } });
  assert.match(shown.code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.deepEqual(auth.pending().map((entry) => entry.name), ["lab"]);
  assert.ok(!JSON.stringify(auth.pending()).includes(shown.code), "the waiting list never shows the code");
  assert.throws(() => auth.approve("AAAAAA"), { reason: "unknown-code" });
  assert.deepEqual(auth.approve(shown.code.toLowerCase()), { name: "lab" });
  const { deviceKey } = await waiting;
  assert.ok(deviceKey.length >= 40);
  assert.deepEqual(auth.pending(), []);

  assert.deepEqual(await auth.authorizeHello({ params: { profile: "lab", deviceKey }, req: forwarded }), {});
  let again = null;
  const other = auth.authorizeHello({ params: { profile: "other", deviceKey }, req: forwarded, onPairing: (pairing) => { again = pairing; } });
  assert.ok(again, "a device key is bound to its profile name");
  auth.close();
  await assert.rejects(other, { reason: "closed" });

  assert.deepEqual(auth.devices().map((entry) => entry.name), ["lab"]);
  assert.equal(auth.forget("lab"), true);
  let paired = null;
  const after = auth.authorizeHello({ params: { profile: "lab", deviceKey }, req: forwarded, onPairing: (pairing) => { paired = pairing; } });
  assert.ok(paired, "a forgotten device pairs again");
  auth.close();
  await assert.rejects(after);
});

test("an HTTP hello polls its pairing ticket until approved", (t) => {
  const auth = createHostLinkAuth({ env: {}, deviceFile: tempDeviceFile(t) });
  const first = auth.authorizeHttpHello({ params: { profile: "wl" }, req: forwarded });
  assert.ok(first.pairing.code && first.pairing.ticket);
  const still = auth.authorizeHttpHello({ params: { profile: "wl", pairingTicket: first.pairing.ticket }, req: forwarded });
  assert.equal(still.pairing.code, first.pairing.code);
  auth.approve(first.pairing.code);
  const done = auth.authorizeHttpHello({ params: { profile: "wl", pairingTicket: first.pairing.ticket }, req: forwarded });
  assert.ok(done.deviceKey);
  assert.deepEqual(auth.authorizeHttpHello({ params: { profile: "wl", deviceKey: done.deviceKey }, req: forwarded }), {});
  auth.close();
});

test("the sidecar holds a forwarded hello for pairing and answers it with a device key", async (t) => {
  const auth = createHostLinkAuth({ env: {}, deviceFile: tempDeviceFile(t) });
  const server = await startHostLinkServer({ port: 0, auth });
  t.after(() => server.close());
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`, ["hostlink.v2"], { headers: { "x-forwarded-for": "203.0.113.9" } });
  t.after(() => socket.terminate());
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hostlink.hello", params: { profile: "paired-js", kind: "exec", language: "javascript" } }));
  const until = async (predicate) => { for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise((r) => setTimeout(r, 10)); };
  await until(() => messages.some((m) => m.method === "hostlink.pairing"));
  const pairing = messages.find((m) => m.method === "hostlink.pairing").params;
  assert.ok(!messages.some((m) => m.id === 1), "no answer before approval");

  const headers = { authorization: `Bearer ${localToken}` };
  const admin = (route, body) => fetch(`http://127.0.0.1:${server.port}/host-link/admin/${route}`, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
  assert.deepEqual((await (await admin("pairing")).json()).pending.map((p) => p.name), ["paired-js"]);
  const withoutToken = await fetch(`http://127.0.0.1:${server.port}/host-link/admin/pairing`);
  assert.equal(withoutToken.status, 404, "pairing administration needs the local token, even from loopback");
  assert.equal((await admin("approve", { code: "ZZZZZZ" })).status, 404);
  assert.deepEqual(await (await admin("approve", { code: pairing.code })).json(), { name: "paired-js" });

  await until(() => messages.some((m) => m.id === 1));
  const answer = messages.find((m) => m.id === 1);
  assert.ok(answer.result.session && answer.result.deviceKey);
  assert.ok(server.list().some((entry) => entry.name === "paired-js"));
});

test("the sidecar closes a forwarded hello with a wrong password", async (t) => {
  const auth = createHostLinkAuth({ env: { HOST_LINK_PASSWORD: "pw" }, deviceFile: tempDeviceFile(t), failedPasswordDelayMs: 0 });
  const server = await startHostLinkServer({ port: 0, auth });
  t.after(() => server.close());
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/host-link/connect`, ["hostlink.v2"], { headers: { "x-forwarded-for": "203.0.113.9" } });
  const closed = new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: String(reason) })));
  const answer = new Promise((resolve) => socket.on("message", (data) => resolve(JSON.parse(String(data)))));
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hostlink.hello", params: { profile: "lab", kind: "exec", language: "javascript", password: "nope" } }));
  assert.equal((await answer).error.data.reason, "password");
  assert.deepEqual(await closed, { code: 1008, reason: "authentication failed" });
});

test("the HTTP execution transport pairs by ticket, and npm run host:approve approves the code", async (t) => {
  const { execFile } = await import("node:child_process");
  const auth = createHostLinkAuth({ env: {}, deviceFile: tempDeviceFile(t) });
  const server = await startHostLinkServer({ port: 0, auth });
  t.after(() => server.close());
  const hello = (extra = {}) => fetch(`http://127.0.0.1:${server.port}/host-link/exec-http`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hostlink.hello", params: { profile: "wl-pair", kind: "exec", language: "wolfram", ...extra } }),
  }).then((response) => response.json());
  const first = await hello();
  const { code, ticket } = first.result.pairing;
  assert.ok(code && ticket);

  // The sidecar runs in this process, so the CLI must run without blocking it.
  const cli = (...args) => new Promise((resolve) => execFile(process.execPath, [fileURLToPath(new URL("./approve.mjs", import.meta.url)), ...args], {
    // The sidecar serves the same /host-link/admin routes the gateway forwards.
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(server.port), HOST_SECRETS_FILE: "nonexistent.env" }, encoding: "utf8",
  }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr })));
  assert.match((await cli()).stdout, /wl-pair from 203\.0\.113\.9/);
  assert.match((await cli(code)).stdout, /Approved wl-pair/);
  assert.equal((await cli("ZZZZZZ")).status, 1);

  const done = await hello({ pairingTicket: ticket });
  assert.ok(done.result.session && done.result.deviceKey);
  assert.ok(server.list().some((entry) => entry.name === "wl-pair"));
  assert.match((await cli("--forget", "wl-pair")).stdout, /Forgot the device key of wl-pair/);
});
