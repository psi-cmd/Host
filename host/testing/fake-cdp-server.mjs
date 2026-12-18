import crypto from "node:crypto";
import http from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeText(text) {
  const payload = Buffer.from(String(text), "utf8");
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  throw new Error("fake CDP payload too large");
}

function tryDecode(buf) {
  if (buf.length < 2) return null;
  const masked = Boolean(buf[1] & 0x80);
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    return null;
  }
  if (masked) {
    if (buf.length < offset + 4 + len) return null;
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) payload[i] = buf[offset + i] ^ mask[i % 4];
    return { text: payload.toString("utf8"), rest: buf.subarray(offset + len) };
  }
  if (buf.length < offset + len) return null;
  return { text: buf.subarray(offset, offset + len).toString("utf8"), rest: buf.subarray(offset + len) };
}

export async function startFakeCdpServer({ pages, onMessage } = {}) {
  const targets = (pages || [
    { id: "page-1", type: "page", title: "Example", url: "https://example.com/" },
  ]).map((page) => ({ ...page }));
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/json/list") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(targets));
      return;
    }
    if (url.pathname === "/json/version") {
      const { port } = server.address();
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser` }));
      return;
    }
    if (url.pathname === "/json/new") {
      const created = {
        id: `page-${targets.length + 1}`,
        type: "page",
        title: "New Tab",
        url: url.search.startsWith("?") ? decodeURIComponent(url.search.slice(1)) : "about:blank",
      };
      const { port } = server.address();
      created.webSocketDebuggerUrl = `ws://127.0.0.1:${port}/devtools/page/${created.id}`;
      targets.push(created);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(created));
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    const ws = {
      send(obj) {
        socket.write(encodeText(JSON.stringify(obj)));
      },
    };
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const decoded = tryDecode(buf);
        if (!decoded) break;
        buf = decoded.rest;
        let msg;
        try {
          msg = JSON.parse(decoded.text);
        } catch {
          continue;
        }
        if (typeof onMessage === "function") {
          onMessage(ws, msg);
          continue;
        }
        if (msg.method === "Runtime.evaluate") {
          const expression = String(msg.params?.expression ?? "");
          ws.send({ id: msg.id, result: { result: { type: "string", value: expression } } });
          ws.send({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [{ value: expression }] } });
          continue;
        }
        ws.send({ id: msg.id, result: {} });
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  for (const target of targets) {
    if (!target.webSocketDebuggerUrl) {
      target.webSocketDebuggerUrl = `ws://127.0.0.1:${port}/devtools/page/${target.id}`;
    }
  }

  return {
    port,
    httpUrl: `http://127.0.0.1:${port}`,
    targets,
    async close() {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}
