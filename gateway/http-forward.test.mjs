import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { parseLocalMcpConfig } from "./local-mcp/config.mjs";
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

test("local_mcp config accepts generic loopback HTTP forwards", () => {
  const parsed = parseLocalMcpConfig({
    httpForwards: [{ path: "/host-link", upstream: "http://127.0.0.1:8792" }],
    sources: [],
  });
  assert.deepEqual(parsed.httpForwards, [{ path: "/host-link", upstream: "http://127.0.0.1:8792" }]);
  assert.throws(() => parseLocalMcpConfig({ httpForwards: [{ path: "/x", upstream: "http://example.com" }], sources: [] }), /loopback/);
});

test("generic HTTP forward proxies ordinary requests and Upgrade streams", async (t) => {
  const upstream = http.createServer((req, res) => {
    res.end(`${req.url}|${req.headers["x-forwarded-host"] || ""}`);
  });
  upstream.on("upgrade", (req, socket, head) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n");
    if (head.length) socket.write(head);
    socket.pipe(socket);
  });
  const upstreamAddress = await listen(upstream);
  t.after(() => upstream.close());

  const forwarder = createHttpForwarder([{ path: "/bridge", upstream: `http://127.0.0.1:${upstreamAddress.port}` }]);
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
  assert.equal(body, "/bridge/a?b=1|public.example");

  const client = net.createConnection({ host: "127.0.0.1", port: outerAddress.port });
  await new Promise((resolve, reject) => { client.once("connect", resolve); client.once("error", reject); });
  client.write("GET /bridge/connect HTTP/1.1\r\nHost: public.example\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\nfirst");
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
