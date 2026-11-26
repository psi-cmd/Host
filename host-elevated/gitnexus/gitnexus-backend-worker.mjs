import { writeFileSync, writeSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PREFIX = "@@GITNEXUS_HOST@@";
const packageRoot = process.argv[2];
if (!packageRoot) throw new Error("GitNexus package root is required");

const send = (value) => writeSync(1, PREFIX + JSON.stringify(value) + "\n");
const backendUrl = pathToFileURL(path.join(packageRoot, "dist/mcp/local/local-backend.js")).href;
const { LocalBackend } = await import(backendUrl);
const backend = new LocalBackend();
const available = await backend.init();
send({ type: "ready", available });

let input = "";
let chain = Promise.resolve();
let idleTimer = null;
const armIdle = () => {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    try { await backend.dispose(); } catch {}
    process.exit(0);
  }, 10 * 60 * 1000);
};
armIdle();
const dispatch = async (line) => {
  armIdle();
  if (!line.trim()) return;
  let request;
  try { request = JSON.parse(line); }
  catch (error) { send({ type: "protocol-error", error: error instanceof Error ? error.message : String(error) }); return; }
  const { id, method, params } = request;
  // Start execution timing when a request leaves the serialized worker queue.
  send({ type: "started", id });
  try {
    const result = await backend.callTool(method, params || {});
    send({ type: "result", id, ok: true, result });
  } catch (error) {
    send({ type: "result", id, ok: false, error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
  }
};
const httpMode = process.argv[3] === "--http";
if (httpMode) {
  const readyFile = process.argv[4];
  const token = process.argv[5];
  if (!readyFile || !token) throw new Error("HTTP mode requires ready file and token");
  const server = http.createServer(async (req, res) => {
    armIdle();
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end("unauthorized"); return; }
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", pid: process.pid }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/call") { res.writeHead(404); res.end("not found"); return; }
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4_000_000) { res.writeHead(413); res.end("payload too large"); return; }
    }
    try {
      const request = JSON.parse(body);
      const result = await backend.callTool(request.method, request.params || {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    }
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    writeFileSync(readyFile, JSON.stringify({ port: address.port, pid: process.pid }), "utf8");
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, async () => {
    server.close();
    try { await backend.dispose(); } catch {}
    process.exit(0);
  });
} else {
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  while (true) {
    const nl = input.indexOf("\n");
    if (nl < 0) break;
    const line = input.slice(0, nl);
    input = input.slice(nl + 1);
    chain = chain.then(() => dispatch(line));
  }
});
process.stdin.on("end", async () => {
  await chain.catch(() => {});
  try { await backend.dispose(); } catch {}
  process.exit(0);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    try { await backend.dispose(); } catch {}
    process.exit(0);
  });
}
}
