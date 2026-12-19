import http from "node:http";

function matchRoute(routes, requestUrl) {
  let pathname;
  try {
    pathname = new URL(requestUrl || "/", "http://localhost").pathname;
  } catch {
    return null;
  }
  return routes.find((route) => pathname === route.path || pathname.startsWith(`${route.path}/`)) || null;
}

function upstreamOptions(route, req) {
  const upstream = new URL(route.upstream);
  const incoming = new URL(req.url || "/", "http://localhost");
  const headers = { ...req.headers };
  // Always append the connecting address, as a proxy does: an upstream on this
  // machine can then tell a forwarded request from a direct local one.
  const peer = req.socket?.remoteAddress || "unknown";
  headers["x-forwarded-for"] = headers["x-forwarded-for"] ? `${headers["x-forwarded-for"]}, ${peer}` : peer;
  if (!headers["x-forwarded-proto"]) headers["x-forwarded-proto"] = req.socket?.encrypted ? "https" : "http";
  if (!headers["x-forwarded-host"] && req.headers.host) headers["x-forwarded-host"] = req.headers.host;
  return {
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port || undefined,
    method: req.method,
    path: `${route.stripPrefix ? incoming.pathname.slice(route.path.length) || "/" : incoming.pathname}${incoming.search}`,
    headers,
  };
}

function encodeConsumedRequestBody(req) {
  if (!req.readableEnded) return null;
  const body = req.body;
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body);

  const contentType = String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  if (contentType === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(body)) {
      if (Array.isArray(value)) {
        for (const item of value) params.append(name, String(item));
      } else if (value != null) {
        params.append(name, String(value));
      }
    }
    return Buffer.from(params.toString());
  }
  if (contentType === "application/json" || contentType.endsWith("+json") || typeof body === "object") {
    return Buffer.from(JSON.stringify(body));
  }
  return Buffer.from(String(body));
}

function writeRawResponseHead(socket, response) {
  const status = `HTTP/${response.httpVersion || "1.1"} ${response.statusCode || 502} ${response.statusMessage || ""}\r\n`;
  const raw = Array.isArray(response.rawHeaders) ? response.rawHeaders : [];
  let headers = "";
  for (let i = 0; i < raw.length; i += 2) headers += `${raw[i]}: ${raw[i + 1]}\r\n`;
  socket.write(`${status}${headers}\r\n`);
}

function writeSocketError(socket, status, message) {
  if (socket.destroyed) return;
  const body = `${message}\n`;
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function createHttpForwarder(initialRoutes = []) {
  let routes = [];
  const forwardedSockets = new Set();
  let attachedServer = null;

  const setRoutes = (nextRoutes = []) => {
    routes = [...nextRoutes].sort((a, b) => b.path.length - a.path.length);
    return routes;
  };
  setRoutes(initialRoutes);

  const handle = (req, res, next) => {
    const route = matchRoute(routes, req.url);
    if (!route) {
      next();
      return;
    }
    const options = upstreamOptions(route, req);
    const replayBody = encodeConsumedRequestBody(req);
    if (replayBody !== null) {
      delete options.headers["transfer-encoding"];
      options.headers["content-length"] = String(replayBody.length);
    }
    const proxyReq = http.request(options, (proxyRes) => {
      res.statusCode = proxyRes.statusCode || 502;
      for (const [name, value] of Object.entries(proxyRes.headers)) {
        if (value != null) res.setHeader(name, value);
      }
      proxyRes.pipe(res);
    });
    proxyReq.once("error", (error) => {
      if (res.headersSent) res.destroy(error);
      else res.status(502).type("text/plain").send(`HTTP forward failed: ${error.message}\n`);
    });
    if (replayBody !== null) proxyReq.end(replayBody);
    else req.pipe(proxyReq);
  };

  const onUpgrade = (req, socket, head) => {
    const route = matchRoute(routes, req.url);
    if (!route) return;
    const proxyReq = http.request(upstreamOptions(route, req));
    let activeUpstreamSocket = null;
    forwardedSockets.add(socket);
    socket.once("close", () => {
      forwardedSockets.delete(socket);
      proxyReq.destroy();
      activeUpstreamSocket?.destroy();
    });
    socket.on("error", () => {
      proxyReq.destroy();
      activeUpstreamSocket?.destroy();
    });
    proxyReq.once("upgrade", (proxyRes, upstreamSocket, upstreamHead) => {
      activeUpstreamSocket = upstreamSocket;
      forwardedSockets.add(upstreamSocket);
      upstreamSocket.once("close", () => {
        forwardedSockets.delete(upstreamSocket);
        socket.destroy();
      });
      upstreamSocket.on("error", () => socket.destroy());
      writeRawResponseHead(socket, proxyRes);
      if (upstreamHead?.length) socket.write(upstreamHead);
      if (head?.length) upstreamSocket.write(head);
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
    });
    proxyReq.once("response", (proxyRes) => {
      writeRawResponseHead(socket, proxyRes);
      proxyRes.pipe(socket);
      proxyRes.once("error", () => socket.destroy());
    });
    proxyReq.once("error", (error) => writeSocketError(socket, "502 Bad Gateway", `HTTP forward failed: ${error.message}`));
    proxyReq.end();
  };

  return Object.freeze({
    handle,
    setRoutes,
    // true when handle() would forward this request: body parsers skip it so the body streams through unread
    // (a parser's size limit would otherwise reject a large upload before it reaches the upstream)
    matches: (req) => matchRoute(routes, req.url) !== null,
    attach(server) {
      if (attachedServer === server) return;
      if (attachedServer) attachedServer.off("upgrade", onUpgrade);
      attachedServer = server;
      server.on("upgrade", onUpgrade);
    },
    close() {
      if (attachedServer) attachedServer.off("upgrade", onUpgrade);
      attachedServer = null;
      for (const socket of forwardedSockets) socket.destroy();
      forwardedSockets.clear();
    },
  });
}
