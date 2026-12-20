import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import express from "express";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { parseGatewayMcpConfig } from "./mcp/config.mjs";
import { createHttpForwarder } from "./http-forward.mjs";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(server.address()); });
  });
}

function readUntil(socket, delimiter) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const index = buffer.indexOf(delimiter);
      if (index < 0) return;
      cleanup();
      resolve({ head: buffer.subarray(0, index), rest: buffer.subarray(index + delimiter.length) });
    };
    const onError = (error) => { cleanup(); reject(error); };
    const cleanup = () => { socket.off("data", onData); socket.off("error", onError); };
    socket.on("data", onData);
    socket.once("error", onError);
  });
}

test("gateway_mcp config accepts generic loopback HTTP forwards", () => {
  const parsed = parseGatewayMcpConfig({
    httpForwards: [{ path: "/host-link", upstream: "http://127.0.0.1:8792" }],
    sources: [],
  });
  assert.deepEqual(parsed.httpForwards, [{ path: "/host-link", upstream: "http://127.0.0.1:8792" }]);
  assert.throws(() => parseGatewayMcpConfig({ httpForwards: [{ path: "/x", upstream: "http://example.com" }], sources: [] }), /loopback/);
  assert.deepEqual(parseGatewayMcpConfig({
    httpForwards: [{ path: "/pi-web/", upstream: "http://127.0.0.1:30141", stripPrefix: true }], sources: [],
  }).httpForwards, [{ path: "/pi-web", upstream: "http://127.0.0.1:30141", stripPrefix: true }]);
  assert.throws(() => parseGatewayMcpConfig({
    httpForwards: [{ path: "/x", upstream: "http://127.0.0.1:30141", stripPrefix: "true" }], sources: [],
  }), /stripPrefix must be a boolean/);
});

for (const stripPrefix of [false, true]) {
test(`generic HTTP forward proxies ordinary requests and Upgrade streams (stripPrefix=${stripPrefix})`, async (t) => {
  const upstream = http.createServer((req, res) => {
    res.end(`${req.url}|${req.headers["x-forwarded-host"] || ""}`);
  });
  upstream.on("upgrade", (req, socket, head) => {
    assert.equal(req.url, stripPrefix ? "/connect?token=a%2Fb" : "/bridge/connect?token=a%2Fb");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    if (head.length) socket.write(head);
    socket.pipe(socket);
  });
  const upstreamAddress = await listen(upstream);
  t.after(() => upstream.close());

  const forwarder = createHttpForwarder([{ path: "/bridge", upstream: `http://127.0.0.1:${upstreamAddress.port}`, stripPrefix }]);
  const outer = http.createServer((req, res) => forwarder.handle(req, res, () => { res.statusCode = 404; res.end("no"); }));
  forwarder.attach(outer);
  const outerAddress = await listen(outer);
  t.after(() => { forwarder.close(); outer.close(); });

  const body = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: outerAddress.port, path: "/bridge/a?b=1", headers: { host: "public.example" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve(text));
    }).once("error", reject);
  });
  assert.equal(body, `${stripPrefix ? "/a" : "/bridge/a"}?b=1|public.example`);
  for (const path of ["/bridge", "/bridge/", "/bridge?x=a%2Fb", "/bridge-other"]) {
    const response = await fetch(`http://127.0.0.1:${outerAddress.port}${path}`);
    if (path === "/bridge-other") {
      assert.equal(response.status, 404);
    } else {
      assert.equal(await response.text(), `${stripPrefix ? path.replace(/^\/bridge/, "").replace(/^(\?|$)/, "/$1") : path}|127.0.0.1:${outerAddress.port}`);
    }
  }

  const client = net.createConnection({ host: "127.0.0.1", port: outerAddress.port });
  await new Promise((resolve, reject) => { client.once("connect", resolve); client.once("error", reject); });
  client.write("GET /bridge/connect?token=a%2Fb HTTP/1.1\r\nHost: public.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nfirst");
  const upgraded = await readUntil(client, Buffer.from("\r\n\r\n"));
  assert.match(upgraded.head.toString("utf8"), /^HTTP\/1\.1 101/);
  let echoed = upgraded.rest.toString("utf8");
  if (!echoed.includes("first")) echoed += (await new Promise((resolve) => client.once("data", (chunk) => resolve(chunk.toString("utf8")))));
  assert.match(echoed, /first/);
  client.write("second");
  const second = await new Promise((resolve, reject) => { client.once("data", (chunk) => resolve(chunk.toString("utf8"))); client.once("error", reject); });
  assert.equal(second, "second");
  client.destroy();
});
}

test("generic HTTP forward replays a JSON body already consumed by Express", async (t) => {
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString("utf8") }));
    });
  });
  const upstreamAddress = await listen(upstream);
  t.after(() => upstream.close());

  const forwarder = createHttpForwarder([{ path: "/bridge", upstream: `http://127.0.0.1:${upstreamAddress.port}` }]);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => forwarder.handle(req, res, next));
  const outer = http.createServer(app);
  const outerAddress = await listen(outer);
  t.after(() => { forwarder.close(); outer.close(); });

  const response = await fetch(`http://127.0.0.1:${outerAddress.port}/bridge/json`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profile: "wolfram", language: "wolfram" }),
  });
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.method, "POST");
  assert.deepEqual(JSON.parse(value.body), { profile: "wolfram", language: "wolfram" });
});

test("generic HTTP forward streams a body larger than the JSON parser's limit when parsing skips forwarded routes", async (t) => {
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ length: Buffer.concat(chunks).length }));
    });
  });
  const upstreamAddress = await listen(upstream);
  t.after(() => upstream.close());

  const forwarder = createHttpForwarder([{ path: "/pi-web", upstream: `http://127.0.0.1:${upstreamAddress.port}`, stripPrefix: true }]);
  const app = express();
  const json = express.json();  // 100 kb: what rejected a pasted screenshot with 413
  app.use((req, res, next) => (forwarder.matches(req) ? next() : json(req, res, next)));
  app.use((req, res, next) => forwarder.handle(req, res, next));
  app.post("/local", (req, res) => res.json({ parsed: typeof req.body }));
  const outer = http.createServer(app);
  const outerAddress = await listen(outer);
  t.after(() => { forwarder.close(); outer.close(); });

  const body = JSON.stringify({ type: "prompt", images: [{ data: "A".repeat(2_000_000) }] });
  const response = await fetch(`http://127.0.0.1:${outerAddress.port}/pi-web/api/agent/x`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).length, Buffer.byteLength(body));
  assert.equal(forwarder.matches({ url: "/pi-web/api/agent/x" }), true);
  assert.equal(forwarder.matches({ url: "/local" }), false);

  const local = await fetch(`http://127.0.0.1:${outerAddress.port}/local`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ a: 1 }),
  });
  assert.deepEqual(await local.json(), { parsed: "object" });  // other routes are still parsed
});

test("Upgrade client reset during upstream handshake does not crash the gateway", async () => {
  const source = [
    'import http from "node:http";',
    'import net from "node:net";',
    `import { createHttpForwarder } from ${JSON.stringify(new URL("./http-forward.mjs", import.meta.url).href)};`,
    'const upstream = http.createServer();',
    'upstream.on("upgrade", (_req, socket) => setTimeout(() => { if (!socket.destroyed) socket.write("HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n"); }, 150));',
    'await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));',
    'const forwarder = createHttpForwarder([{ path: "/bridge", upstream: `http://127.0.0.1:${upstream.address().port}` }]);',
    'const outer = http.createServer();',
    'forwarder.attach(outer);',
    'await new Promise((resolve) => outer.listen(0, "127.0.0.1", resolve));',
    'const client = net.createConnection({ host: "127.0.0.1", port: outer.address().port }, () => {',
    '  client.write("GET /bridge/connect HTTP/1.1\\r\\nHost: local\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n");',
    '  setTimeout(() => client.resetAndDestroy(), 20);',
    '});',
    'client.on("error", () => {});',
    'setTimeout(() => { forwarder.close(); outer.close(); upstream.close(); console.log("survived"); }, 350);',
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(exitCode, 0, stderr);
  assert.match(stdout, /survived/);
});

test("generic HTTP forward appends the connecting address to X-Forwarded-For", async (t) => {
  const upstream = http.createServer((req, res) => res.end(String(req.headers["x-forwarded-for"] ?? "")));
  upstream.on("upgrade", (req, socket) => {
    socket.end(`HTTP/1.1 400 Bad Request\r\nX-Seen-For: ${req.headers["x-forwarded-for"] ?? ""}\r\nContent-Length: 0\r\n\r\n`);
  });
  const upstreamAddress = await listen(upstream);
  t.after(() => upstream.close());
  const forwarder = createHttpForwarder([{ path: "/bridge", upstream: `http://127.0.0.1:${upstreamAddress.port}` }]);
  const outer = http.createServer((req, res) => forwarder.handle(req, res, () => { res.statusCode = 404; res.end("no"); }));
  forwarder.attach(outer);
  const outerAddress = await listen(outer);
  t.after(() => { forwarder.close(); outer.close(); });

  assert.equal(await (await fetch(`http://127.0.0.1:${outerAddress.port}/bridge/x`)).text(), "127.0.0.1");
  const claimed = await fetch(`http://127.0.0.1:${outerAddress.port}/bridge/x`, { headers: { "x-forwarded-for": "203.0.113.9" } });
  assert.equal(await claimed.text(), "203.0.113.9, 127.0.0.1", "a client's own header is kept, never replaced");

  const client = net.createConnection({ host: "127.0.0.1", port: outerAddress.port });
  await new Promise((resolve, reject) => { client.once("connect", resolve); client.once("error", reject); });
  client.write("GET /bridge/connect HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  const head = (await readUntil(client, Buffer.from("\r\n\r\n"))).head.toString();
  client.destroy();
  assert.match(head, /X-Seen-For: 127\.0\.0\.1/i); // header names are case-insensitive
});
