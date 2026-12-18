import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  createHostLinkConnection,
  decodeBinaryMessage,
  encodeBinaryMessage,
  HOST_LINK_BINARY,
  HostLinkRpcError,
} from "./link-rpc.mjs";

// A WebSocket stand-in whose sends complete only when the test flushes them,
// the way ws reports a send once its bytes reach the socket.
function fakeSocket() {
  const ws = new EventEmitter();
  ws.OPEN = 1;
  ws.readyState = 1;
  ws.sent = [];
  ws.pending = [];
  ws.closedWith = null;
  ws.send = (data, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    ws.sent.push(typeof data === "string" ? JSON.parse(data) : decodeBinaryMessage(data));
    if (cb) ws.pending.push(cb);
  };
  ws.flush = (count = Infinity) => {
    for (let i = 0; i < count && ws.pending.length; i++) ws.pending.shift()(null);
  };
  ws.close = (code, reason) => {
    ws.closedWith = { code, reason };
    ws.readyState = 3;
    ws.emit("close");
  };
  ws.terminate = () => ws.close(1006, "");
  ws.receive = (message) => ws.emit("message", Buffer.from(JSON.stringify(message)), false);
  ws.receiveBinary = (kind, channel, payload) => ws.emit("message", encodeBinaryMessage(kind, channel, Buffer.from(payload)), true);
  return ws;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("binary messages carry kind, a big-endian channel and the payload", () => {
  const encoded = encodeBinaryMessage(2, 0x01020304, Buffer.from("ab"));
  assert.deepEqual([...encoded.subarray(0, 5)], [2, 1, 2, 3, 4]);
  const decoded = decodeBinaryMessage(encoded);
  assert.equal(decoded.kind, 2);
  assert.equal(decoded.channel, 0x01020304);
  assert.equal(decoded.payload.toString(), "ab");
  assert.throws(() => decodeBinaryMessage(Buffer.from([1, 0, 0])), HostLinkRpcError);
});

test("requests settle from responses; unknown and late answers are dropped", async () => {
  const ws = fakeSocket();
  const connection = createHostLinkConnection(ws);
  const ok = connection.request("file.remove", { path: "/a" });
  const bad = connection.request("file.read", { path: "/b" });
  assert.deepEqual(ws.sent.map((message) => message.method), ["file.remove", "file.read"]);
  ws.receive({ jsonrpc: "2.0", id: 999, result: {} });
  ws.receive({ jsonrpc: "2.0", id: ok.id, result: { done: true } });
  ws.receive({ jsonrpc: "2.0", id: bad.id, error: { code: 2, message: "file not found", data: { path: "/b" } } });
  assert.deepEqual(await ok.promise, { done: true });
  await assert.rejects(bad.promise, (error) => error instanceof HostLinkRpcError && error.code === 2 && error.data.path === "/b");
  ws.receive({ jsonrpc: "2.0", id: ok.id, result: { again: true } });
  assert.equal(connection.requests.size, 0);
  assert.equal(connection.closed, false);
});

test("cancel settles at once, tells the remote, and drops the late answer", async () => {
  const ws = fakeSocket();
  const connection = createHostLinkConnection(ws);
  const entry = connection.request("exec.run", { source: "x" });
  connection.cancel(entry.id, new Error("timed out"));
  await assert.rejects(entry.promise, /timed out/);
  assert.deepEqual(ws.sent.at(-1), { jsonrpc: "2.0", method: "$/cancelRequest", params: { id: entry.id } });
  ws.receive({ jsonrpc: "2.0", id: entry.id, result: { value: 1 } });
  connection.cancel(entry.id, new Error("again"));
  assert.equal(ws.sent.filter((message) => message.method === "$/cancelRequest").length, 1);
});

test("a data send resolves only once the socket has taken it", async () => {
  const ws = fakeSocket();
  const connection = createHostLinkConnection(ws);
  let done = false;
  const sending = connection.sendData(HOST_LINK_BINARY.file, 7, Buffer.from("chunk")).then(() => { done = true; });
  await tick();
  assert.equal(done, false, "the sender waits instead of queueing more");
  ws.flush();
  await sending;
  assert.equal(done, true);
});

test("an abort signal or a closed connection interrupts a blocked send", async () => {
  const ws = fakeSocket();
  const connection = createHostLinkConnection(ws);
  const abort = new AbortController();
  const blocked = connection.sendData(HOST_LINK_BINARY.file, 1, Buffer.from("a"), { signal: abort.signal });
  abort.abort(new Error("write cancelled"));
  await assert.rejects(blocked, /write cancelled/);

  const pending = connection.request("file.read", { path: "/x" });
  const stuck = connection.sendData(HOST_LINK_BINARY.shell, 2, Buffer.from("b"));
  ws.close(1006, "");
  await assert.rejects(stuck, /closed/);
  await assert.rejects(pending.promise, /closed/);
  assert.equal(connection.closed, true);
  await assert.rejects(connection.sendData(HOST_LINK_BINARY.shell, 2, Buffer.from("c")), /closed/);
});

test("a channel lane keeps control messages behind its queued data", async () => {
  const ws = fakeSocket();
  const connection = createHostLinkConnection(ws);
  const order = [];
  connection.lane(5, async () => { await connection.sendData(HOST_LINK_BINARY.shell, 5, Buffer.from("one")); order.push("one"); });
  connection.lane(5, async () => { await connection.sendData(HOST_LINK_BINARY.shell, 5, Buffer.from("two")); order.push("two"); });
  connection.lane(5, () => { connection.notify("shell.close", { channel: 5 }); order.push("close"); });
  // Another channel is not held up by channel 5.
  await connection.lane(6, () => { order.push("other"); });
  assert.deepEqual(order, ["other"]);
  ws.flush(1);
  await tick();
  ws.flush(1);
  await tick();
  await tick();
  assert.deepEqual(order, ["other", "one", "two", "close"]);
  assert.deepEqual(ws.sent.map((message) => message.method ?? message.payload.toString()), ["one", "two", "shell.close"]);
});

test("a malformed text message fails every request and closes with 1002", async () => {
  const ws = fakeSocket();
  const connection = createHostLinkConnection(ws);
  const entry = connection.request("file.read", { path: "/x" });
  ws.emit("message", Buffer.from("not json\n"), false);
  await assert.rejects(entry.promise);
  assert.equal(ws.closedWith.code, 1002);
});

test("notifications reach their handler and remote requests are refused when not accepted", () => {
  const ws = fakeSocket();
  const notes = [];
  createHostLinkConnection(ws, { onNotification: (method, params) => notes.push([method, params]) });
  ws.receive({ jsonrpc: "2.0", method: "shell.exit", params: { channel: 3, status: 0 } });
  ws.receive({ jsonrpc: "2.0", id: 4, method: "file.read", params: {} });
  assert.deepEqual(notes, [["shell.exit", { channel: 3, status: 0 }]]);
  assert.equal(ws.sent.at(-1).error.code, -32601);
});
