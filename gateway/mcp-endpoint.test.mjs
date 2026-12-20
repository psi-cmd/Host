import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
// The upstream stays on the v1 SDK: the gateway has to keep serving upstreams that have not moved.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerMountScopes } from "./config.mjs";
import { setGatewayMcpSources } from "./mcp/gateway.mjs";
import { createMcpEndpoint, exposedScopesFor } from "./mcp-endpoint.mjs";
import { hostIcons } from "../shared/host-brand.mjs";

async function startPingUpstream() {
  let requests = 0;
  const httpServer = createServer(async (req, res) => {
    requests += 1;
    const server = new McpServer({ name: "ping-upstream", version: "0.0.1" });
    server.registerTool("ping", { description: "Answer pong", inputSchema: {} }, async () => ({
      content: [{ type: "text", text: "pong" }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${httpServer.address().port}/mcp`, server: httpServer, requests: () => requests };
}

const close = (server) => new Promise((resolve) => server.close(resolve));

async function startGateway(t) {
  const upstream = await startPingUpstream();
  registerMountScopes(["local.ping"]);
  setGatewayMcpSources([{
    id: "ping",
    title: "Ping",
    scope: "local.ping",
    upstream: { type: "http", url: upstream.url },
    upstreamAuth: { type: "none" },
    export: { allowTools: ["*"] },
  }]);
  const app = express();
  app.use(express.json());
  const handle = createMcpEndpoint({ enabledAuth: false });
  app.post("/mcp", handle);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(async () => {
    setGatewayMcpSources([]);
    registerMountScopes([]);
    await close(server);
    await close(upstream.server);
  });
  return { upstream, url: new URL(`http://127.0.0.1:${server.address().port}/mcp?scope=local.ping`) };
}

test("a request sees its ?scope= mounts, else its token's", () => {
  registerMountScopes(["local.a", "local.b"]);
  try {
    assert.deepEqual(exposedScopesFor({ scope: "local.a" }, { scopes: ["local.b"] }), ["local.a"]);
    assert.deepEqual(exposedScopesFor({ scope: [] }, { scopes: ["local.b"] }), ["local.b"]);
    assert.deepEqual(exposedScopesFor({}, undefined), []);
  } finally {
    registerMountScopes([]);
  }
});

test("2025-era requests keep stateless JSON answers, and cancellations never reach a cold upstream", async (t) => {
  const { upstream, url } = await startGateway(t);
  const post = (body) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify(body),
  });
  const cancellation = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42 } };
  for (const body of [cancellation, [cancellation, { ...cancellation, params: { requestId: 43 } }]]) {
    const response = await post(body);
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "");
  }
  assert.equal(upstream.requests(), 0, "cancellation must not connect to a cold upstream");

  const listing = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.equal(listing.status, 200);
  assert.match(listing.headers.get("content-type"), /^application\/json/);
  assert.deepEqual((await listing.json()).result.tools.map((tool) => tool.name), ["ping"]);
});

for (const era of ["legacy", "modern"]) {
  test(`an SDK v2 client speaking the ${era} protocol lists and calls mounted tools`, async (t) => {
    const { url } = await startGateway(t);
    const client = new Client(
      { name: "probe", version: "0.0.1" },
      era === "modern" ? { versionNegotiation: { mode: "auto" } } : {},
    );
    await client.connect(new StreamableHTTPClientTransport(url));
    t.after(() => client.close());
    assert.equal(client.getProtocolEra(), era);
    assert.deepEqual(client.getServerVersion().icons, hostIcons());

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["ping"]);
    assert.deepEqual(tools[0]._meta.gatewayMcp, { id: "ping", scope: "local.ping" });

    const result = await client.callTool({ name: "ping", arguments: {} });
    assert.deepEqual(result.content, [{ type: "text", text: "pong" }]);

    await assert.rejects(client.callTool({ name: "missing", arguments: {} }), /Tool missing not found/);
  });
}
