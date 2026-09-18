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
  if (!headers["x-forwarded-proto"]) headers["x-forwarded-proto"] = req.socket?.encrypted ? "https" : "http";
  if (!headers["x-forwarded-host"] && req.headers.host) headers["x-forwarded-host"] = req.headers.host;
  return {
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port || undefined,
    method: req.method,
    path: `${incoming.pathname}${incoming.search}`,
    headers,
  };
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
  const upgradedSockets = new Set();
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
    const proxyReq = http.request(upstreamOptions(route, req), (proxyRes) => {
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
    req.pipe(proxyReq);
  };

  const onUpgrade = (req, socket, head) => {
    const route = matchRoute(routes, req.url);
    if (!route) return;
    const proxyReq = http.request(upstreamOptions(route, req));
    proxyReq.once("upgrade", (proxyRes, upstreamSocket, upstreamHead) => {
      upgradedSockets.add(socket);
      upgradedSockets.add(upstreamSocket);
      const forget = () => {
        upgradedSockets.delete(socket);
        upgradedSockets.delete(upstreamSocket);
      };
      writeRawResponseHead(socket, proxyRes);
      if (upstreamHead?.length) socket.write(upstreamHead);
      if (head?.length) upstreamSocket.write(head);
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
      socket.once("close", () => { forget(); upstreamSocket.destroy(); });
      upstreamSocket.once("close", () => { forget(); socket.destroy(); });
      socket.once("error", () => upstreamSocket.destroy());
      upstreamSocket.once("error", () => socket.destroy());
    });
    proxyReq.once("response", (proxyRes) => {
      writeRawResponseHead(socket, proxyRes);
      proxyRes.pipe(socket);
    });
    proxyReq.once("error", (error) => writeSocketError(socket, "502 Bad Gateway", `HTTP forward failed: ${error.message}`));
    proxyReq.end();
  };

  return Object.freeze({
    handle,
    setRoutes,
    attach(server) {
      if (attachedServer === server) return;
      if (attachedServer) attachedServer.off("upgrade", onUpgrade);
      attachedServer = server;
      server.on("upgrade", onUpgrade);
    },
    close() {
      if (attachedServer) attachedServer.off("upgrade", onUpgrade);
      attachedServer = null;
      for (const socket of upgradedSockets) socket.destroy();
      upgradedSockets.clear();
    },
  });
}
