// HostLink/2 wire protocol (docs/design/host-link-2.md): JSON-RPC 2.0 control
// messages, one per WebSocket text message, and binary messages carrying
// shell and file bytes. This module encodes, routes and tracks requests; the
// endpoints in server.mjs own lifetimes, timeouts and cleanup.

export const HOST_LINK_SUBPROTOCOL = "hostlink.v2";
export const HOST_LINK_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const HOST_LINK_CHUNK_BYTES = 64 * 1024;
export const HOST_LINK_BINARY = Object.freeze({ shell: 1, file: 2 });
export const HOST_LINK_ERROR = Object.freeze({
  execution: 1,
  notFound: 2,
  io: 3,
  shellStart: 5,
  protocol: 6,
  unauthorized: 7,
  methodNotFound: -32601,
  invalidParams: -32602,
  cancelled: -32800,
});

const BINARY_HEADER_BYTES = 5;
const MAX_ID = 0xffffffff;

export class HostLinkRpcError extends Error {
  constructor(code, message, data) {
    super(String(message || `HostLink error ${code}`));
    this.name = "HostLinkRpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export function encodeBinaryMessage(kind, channel, payload) {
  const body = Buffer.from(payload ?? Buffer.alloc(0));
  const header = Buffer.allocUnsafe(BINARY_HEADER_BYTES);
  header[0] = kind;
  header.writeUInt32BE(channel >>> 0, 1);
  return Buffer.concat([header, body]);
}

export function decodeBinaryMessage(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
  if (bytes.length < BINARY_HEADER_BYTES) throw new HostLinkRpcError(HOST_LINK_ERROR.protocol, "HostLink binary message is shorter than its header");
  return { kind: bytes[0], channel: bytes.readUInt32BE(1), payload: bytes.subarray(BINARY_HEADER_BYTES) };
}

/** Parse one text message as a JSON-RPC 2.0 message; throws on anything else. */
export function parseRpcMessage(text) {
  const message = JSON.parse(String(text));
  if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") {
    throw new HostLinkRpcError(HOST_LINK_ERROR.protocol, "HostLink message is not a JSON-RPC 2.0 object");
  }
  return message;
}

export const rpcRequest = (id, method, params = {}) => ({ jsonrpc: "2.0", id, method, params });
export const rpcNotification = (method, params = {}) => ({ jsonrpc: "2.0", method, params });
export const rpcResult = (id, result = {}) => ({ jsonrpc: "2.0", id, result });
export const rpcError = (id, code, message, data) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message: String(message), ...(data === undefined ? {} : { data }) },
});

/**
 * Wrap an open `ws` WebSocket in a HostLink/2 connection.
 *
 * - Requests Host sends live in one table keyed by id. An entry carries the
 *   caller's own state (timers, progress, chunks) next to resolve/reject; a
 *   response or file data for an id no longer in the table is dropped.
 * - Control messages go out at once. Data goes through `sendData`, which
 *   resolves only once `ws` has flushed the chunk, so each sender holds at
 *   most one chunk; `lane(channel)` keeps one channel's sends in order.
 */
export function createHostLinkConnection(ws, { onBinary = () => {}, onNotification = () => {}, onRequest = null, onClose = () => {} } = {}) {
  const requests = new Map();
  const lanes = new Map();
  let nextId = 1;
  let closed = false;
  let closeError = null;

  const sendText = (message) => {
    if (closed || ws.readyState !== ws.OPEN) throw closeError || new Error("HostLink connection is closed");
    ws.send(JSON.stringify(message));
  };

  const connection = {
    requests,
    get closed() { return closed; },
    allocateId() {
      const id = nextId;
      nextId = nextId >= MAX_ID ? 1 : nextId + 1;
      return id;
    },
    /** Send a request; `state` is merged into its table entry. Returns the entry. */
    request(method, params = {}, state = {}) {
      const id = state.id ?? connection.allocateId();
      let entry;
      const promise = new Promise((resolve, reject) => {
        entry = { ...state, id, method, resolve, reject, settled: false };
      });
      entry.promise = promise;
      requests.set(id, entry);
      try {
        sendText(rpcRequest(id, method, params));
      } catch (error) {
        connection.settle(id, error);
      }
      return entry;
    },
    /** Settle a table entry with a result or an Error; later answers for it are dropped. */
    settle(id, outcome, { isError = outcome instanceof Error } = {}) {
      const entry = requests.get(id);
      if (!entry) return false;
      requests.delete(id);
      entry.settled = true;
      clearTimeout(entry.timer);
      if (isError) entry.reject(outcome);
      else entry.resolve(outcome);
      return true;
    },
    /** Best-effort cancel: forget the entry, settle it with `error`, tell the remote. */
    cancel(id, error) {
      if (!connection.settle(id, error)) return;
      try { sendText(rpcNotification("$/cancelRequest", { id })); } catch {}
    },
    notify(method, params = {}) {
      sendText(rpcNotification(method, params));
    },
    respond(id, result) {
      sendText(rpcResult(id, result));
    },
    respondError(id, code, message, data) {
      sendText(rpcError(id, code, message, data));
    },
    /** Send one data chunk; resolves when flushed, rejects if `signal` aborts or the connection closes. */
    sendData(kind, channel, payload, { signal } = {}) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason || new Error("HostLink send aborted"));
        if (closed || ws.readyState !== ws.OPEN) return reject(closeError || new Error("HostLink connection is closed"));
        const onAbort = () => finish(signal.reason || new Error("HostLink send aborted"));
        let done = false;
        const finish = (error) => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", onAbort);
          waiters.delete(finish);
          if (error) reject(error);
          else resolve();
        };
        waiters.add(finish);
        signal?.addEventListener("abort", onAbort, { once: true });
        ws.send(encodeBinaryMessage(kind, channel, payload), { binary: true }, (error) => finish(error || null));
      });
    },
    /** Run `task` after every earlier task queued on the same channel. */
    lane(channel, task) {
      const previous = lanes.get(channel) || Promise.resolve();
      const next = previous.catch(() => {}).then(task);
      const tail = next.catch(() => {});
      lanes.set(channel, tail);
      void tail.then(() => { if (lanes.get(channel) === tail) lanes.delete(channel); });
      return next;
    },
    /** Fail every pending request and send with `error`, then close. */
    abort(error, code = 1000, reason = "") {
      failAll(error);
      connection.close(code, reason);
    },
    close(code = 1000, reason = "") {
      try { ws.close(code, reason); } catch { ws.terminate(); }
    },
  };
  const waiters = new Set();

  const failAll = (error) => {
    if (closed) return;
    closed = true;
    closeError = error;
    for (const finish of [...waiters]) finish(error);
    for (const id of [...requests.keys()]) connection.settle(id, error);
    onClose(error);
  };

  ws.on("message", (data, isBinary) => {
    if (closed) return;
    try {
      if (isBinary) {
        onBinary(decodeBinaryMessage(data));
        return;
      }
      const message = parseRpcMessage(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
      if (message.method !== undefined) {
        if (message.id === undefined) onNotification(message.method, message.params || {});
        else if (onRequest) onRequest(message.id, message.method, message.params || {});
        else connection.respondError(message.id, HOST_LINK_ERROR.methodNotFound, `HostLink does not accept ${message.method}`);
        return;
      }
      const id = typeof message.id === "number" ? message.id : Number(message.id);
      const entry = requests.get(id);
      if (!entry) return;
      if (message.error) {
        const { code, message: text, data: detail } = message.error;
        if (entry.onError) entry.onError(new HostLinkRpcError(code, text, detail));
        else connection.settle(id, new HostLinkRpcError(code, text, detail));
      } else if (entry.onResult) {
        entry.onResult(message.result ?? {});
      } else {
        connection.settle(id, message.result ?? {}, { isError: false });
      }
    } catch (error) {
      failAll(error instanceof Error ? error : new Error(String(error)));
      connection.close(1002, "HostLink protocol error");
    }
  });
  ws.once("close", () => failAll(new Error("HostLink connection closed")));
  ws.once("error", (error) => failAll(error));

  return connection;
}
