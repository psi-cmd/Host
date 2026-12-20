import { Readable } from "node:stream";
import { createProxyServer } from "httpxy";

function matchRoute(routes, requestUrl) {
  let pathname;
  try {
    pathname = new URL(requestUrl || "/", "http://localhost").pathname;
  } catch {
    return null;
  }
  return routes.find((route) => pathname === route.path || pathname.startsWith(`${route.path}/`)) || null;
}

// Point the request at its upstream: X-Forwarded-* as a proxy sets them, and
// the path with the route's prefix removed when the route asks for that. The
// connecting address is always appended to X-Forwarded-For, so an upstream on
// this machine can tell a forwarded request from a direct local one.
function prepareForward(route, req) {
  const peer = req.socket?.remoteAddress || "unknown";
  const prior = req.headers["x-forwarded-for"];
  req.headers["x-forwarded-for"] = prior ? `${prior}, ${peer}` : peer;
  if (!req.headers["x-forwarded-proto"]) req.headers["x-forwarded-proto"] = req.socket?.encrypted ? "https" : "http";
  if (!req.headers["x-forwarded-host"] && req.headers.host) req.headers["x-forwarded-host"] = req.headers.host;
  const incoming = new URL(req.url || "/", "http://localhost");
  const pathname = route.stripPrefix ? incoming.pathname.slice(route.path.length) || "/" : incoming.pathname;
  req.url = `${pathname}${incoming.search}`;
  return new URL(route.upstream).origin;
}

// A body that a parser in front already read cannot stream through again; it
// is sent re-encoded from what the parser made of it.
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

function writeSocketError(socket, status, message) {
  if (socket.destroyed) return;
  const body = `${message}\n`;
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

/**
 * Forwards requests under configured path prefixes to loopback upstreams,
 * WebSocket upgrades included, through httpxy. Routes can be replaced while
 * running; the longest matching prefix wins.
 */
export function createHttpForwarder(initialRoutes = []) {
  let routes = [];
  const forwardedSockets = new Set();
  let attachedServer = null;
  // proxyTimeout 0: a forwarded stream (an event stream, a long poll) may stay
  // quiet for as long as its upstream likes.
  const proxy = createProxyServer({ proxyTimeout: 0 });
  const track = (socket) => {
    forwardedSockets.add(socket);
    socket.once("close", () => forwardedSockets.delete(socket));
  };
  proxy.on("open", track);
  // Failures are answered by the handlers below; the listener keeps an
  // unanswered error event from throwing.
  proxy.on("error", () => {});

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
    const target = prepareForward(route, req);
    const replayBody = encodeConsumedRequestBody(req);
    if (replayBody !== null) {
      delete req.headers["transfer-encoding"];
      req.headers["content-length"] = String(replayBody.length);
    }
    proxy.web(req, res, { target, ...(replayBody !== null ? { buffer: Readable.from([replayBody]) } : {}) }).catch((error) => {
      if (res.headersSent) res.destroy(error);
      else res.status(502).type("text/plain").send(`HTTP forward failed: ${error.message}\n`);
    });
  };

  const onUpgrade = (req, socket, head) => {
    const route = matchRoute(routes, req.url);
    if (!route) return;
    track(socket);
    socket.on("error", () => socket.destroy());
    const target = prepareForward(route, req);
    proxy.ws(req, socket, { target }, head).catch((error) =>
      writeSocketError(socket, "502 Bad Gateway", `HTTP forward failed: ${error.message}`));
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
