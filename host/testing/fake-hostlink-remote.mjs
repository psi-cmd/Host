// A scriptable HostLink/2 remote for tests: it connects with the hostlink.v2
// subprotocol, sends hostlink.hello, and hands every request, notification
// and binary message to the test.
import WebSocket from "ws";
import { decodeBinaryMessage, encodeBinaryMessage, HOST_LINK_SUBPROTOCOL } from "../link-rpc.mjs";

/**
 * @param {object} options
 * @param {number} options.port Host link server port.
 * @param {object} options.hello hostlink.hello params, e.g. { profile, kind: "shell", shell: "sh" }.
 * @param {(message: object, remote: object) => void} [options.onRequest] Host requests and notifications.
 * @param {(kind: number, channel: number, payload: Buffer, remote: object) => void} [options.onBinary]
 * @param {boolean} [options.waitForHello=true] Resolve only after the hello result or error.
 */
export async function connectFakeHostLinkRemote({ port, hello, onRequest = () => {}, onBinary = () => {}, waitForHello = true, protocols = [HOST_LINK_SUBPROTOCOL] }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/host-link/connect`, protocols);
  const received = [];
  let helloReply = null;
  let resolveHello;
  const helloSettled = new Promise((resolve) => { resolveHello = resolve; });
  const closed = new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));

  const remote = {
    ws,
    received,
    closed,
    get hello() { return helloReply; },
    json(message) { ws.send(JSON.stringify(message)); },
    result(id, result = {}) { remote.json({ jsonrpc: "2.0", id, result }); },
    error(id, code, message, data) { remote.json({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } }); },
    notify(method, params) { remote.json({ jsonrpc: "2.0", method, params }); },
    bytes(kind, channel, payload) { ws.send(encodeBinaryMessage(kind, channel, Buffer.from(payload))); },
    close() { try { ws.close(); } catch {} },
    terminate() { try { ws.terminate(); } catch {} },
  };

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      const { kind, channel, payload } = decodeBinaryMessage(Buffer.from(data));
      onBinary(kind, channel, payload, remote);
      return;
    }
    const message = JSON.parse(data.toString());
    received.push(message);
    if (message.id === 1 && !message.method) {
      helloReply = message;
      resolveHello(message);
      return;
    }
    onRequest(message, remote);
  });
  ws.on("error", () => {});
  closed.then(() => resolveHello(null));

  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("unexpected-response", (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode, headers: res.headers })));
    ws.once("error", reject);
  });
  remote.json({ jsonrpc: "2.0", id: 1, method: "hostlink.hello", params: hello });
  if (waitForHello) await helloSettled;
  return remote;
}

/** Collects the bytes of each file.write request and answers once the declared size has arrived. */
export function fakeFileStore(files = new Map()) {
  const writes = new Map();
  return {
    files,
    writes,
    onRequest(message, remote) {
      const { id, method, params = {} } = message;
      if (method === "file.write") {
        const state = { path: String(params.path), size: Number(params.size), chunks: [], received: 0 };
        if (state.size === 0) {
          files.set(state.path, Buffer.alloc(0));
          remote.result(id, {});
        } else {
          writes.set(id, state);
        }
        return true;
      }
      if (method === "file.read") {
        const bytes = files.get(String(params.path));
        if (!bytes) {
          remote.error(id, 2, "file not found");
          return true;
        }
        for (let offset = 0; offset < bytes.length; offset += 3) remote.bytes(2, id, bytes.subarray(offset, offset + 3));
        remote.result(id, { size: bytes.length });
        return true;
      }
      if (method === "file.remove") {
        files.delete(String(params.path));
        remote.result(id, {});
        return true;
      }
      return false;
    },
    onBinary(kind, channel, payload, remote) {
      if (kind !== 2) return false;
      const state = writes.get(channel);
      if (!state) return true;
      state.chunks.push(Buffer.from(payload));
      state.received += payload.length;
      if (state.received === state.size) {
        writes.delete(channel);
        files.set(state.path, Buffer.concat(state.chunks));
        remote.result(channel, {});
      }
      return true;
    },
  };
}
