import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { parseLocalMcpConfig, toolAllowedByExport } from "../local-mcp-config.mjs";
import { isBuiltinScopeName, normalizeScopeList, registerMountScopes } from "../config.mjs";
import {
  callGatewayTool,
  closeAllGatewaySessions,
  getInstructionsForExposedScopes,
  listGatewayToolsForScope,
  registerGatewayTools,
  setLocalMcpSources,
} from "../mcp-gateway.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

test("parseLocalMcpConfig requires scope and rejects builtin collision", () => {
  assert.throws(
    () =>
      parseLocalMcpConfig({
        sources: [{ id: "x", upstream: { type: "http", url: "http://127.0.0.1:9/mcp" } }],
      }),
    /scope/,
  );

  assert.throws(
    () =>
      parseLocalMcpConfig({
        sources: [
          {
            id: "x",
            scope: "read",
            upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
          },
        ],
      }),
    /builtin/,
  );

  assert.throws(
    () =>
      parseLocalMcpConfig({
        sources: [
          {
            id: "x",
            scope: "youtube.subtitles",
            upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
          },
        ],
      }),
    /builtin/,
  );

  assert.throws(
    () =>
      parseLocalMcpConfig({
        sources: [
          {
            id: "a",
            scope: "local.files",
            upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
          },
          {
            id: "b",
            scope: "local.files",
            upstream: { type: "http", url: "http://127.0.0.1:10/mcp" },
          },
        ],
      }),
    /duplicate mount scope/,
  );

  assert.throws(
    () =>
      parseLocalMcpConfig({
        sources: [
          {
            id: "a",
            scope: "local.files",
            upstream: { type: "http", url: "http://example.com/mcp" },
          },
        ],
      }),
    /loopback/,
  );

  const ok = parseLocalMcpConfig({
    sources: [
      {
        id: "files",
        scope: "local.files",
        title: "Files",
        upstream: { type: "http", url: "http://127.0.0.1:7101/mcp" },
        export: { allowTools: ["search"], serverInstructions: "files only" },
      },
    ],
  });
  assert.equal(ok.sources.length, 1);
  assert.equal(ok.sources[0].scope, "local.files");
  assert.equal(isBuiltinScopeName("local.files"), false);
});

test("toolAllowedByExport respects allowlist", () => {
  assert.equal(toolAllowedByExport({ allowTools: ["*"] }, "anything"), true);
  assert.equal(toolAllowedByExport({ allowTools: ["search"] }, "search"), true);
  assert.equal(toolAllowedByExport({ allowTools: ["search"] }, "other"), false);
});

test("registerMountScopes makes normalizeScopeList accept custom scopes", () => {
  registerMountScopes([]);
  assert.deepEqual(normalizeScopeList(["local.files"]), []);
  registerMountScopes(["local.files"]);
  assert.deepEqual(normalizeScopeList(["local.files", "read"]), ["local.files", "read"]);
  registerMountScopes([]);
});

async function startFakeUpstream() {
  const { z } = await import("zod");
  const httpServer = createServer(async (req, res) => {
    const server = new McpServer({ name: "fake-upstream", version: "0.0.1" });
    server.registerTool(
      "echo_text",
      {
        description: "Echo a string",
        inputSchema: { text: z.string() },
      },
      async ({ text }) => ({
        content: [{ type: "text", text: String(text) }],
      }),
    );
    server.registerTool(
      "hidden_tool",
      {
        description: "Should be filterable",
        inputSchema: {},
      },
      async () => ({ content: [{ type: "text", text: "hidden" }] }),
    );

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const parsed = body ? JSON.parse(body) : undefined;
    await transport.handleRequest(req, res, parsed);
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();
  const url = `http://127.0.0.1:${port}/mcp`;
  return {
    url,
    async close() {
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

test("gateway lists, filters, overrides, and calls upstream tools", async () => {
  const upstream = await startFakeUpstream();
  try {
    const source = {
      id: "fake",
      title: "Fake",
      scope: "local.fake",
      upstream: { type: "http", url: upstream.url },
      upstreamAuth: { type: "none" },
      export: {
        allowTools: ["echo_text"],
        serverInstructions: "Use echo_text only.",
        toolOverrides: {
          echo_text: { title: "Echo", description: "Echo via gateway" },
        },
      },
    };
    registerMountScopes([source.scope]);
    setLocalMcpSources([source]);

    assert.equal(getInstructionsForExposedScopes(["local.fake"]), "Use echo_text only.");

    const tools = await listGatewayToolsForScope("local.fake", { forceRefresh: true });
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "echo_text");
    assert.equal(tools[0].title, "Echo");
    assert.equal(tools[0].description, "Echo via gateway");

    const result = await callGatewayTool("local.fake", "echo_text", { text: "hello" });
    assert.match(JSON.stringify(result), /hello/);

    const mcp = new McpServer({ name: "north", version: "0.0.1" });
    await registerGatewayTools(mcp, {
      exposedScopes: ["local.fake"],
      enabledAuth: false,
      registeredToolNames: new Set(),
      requireToolScope: () => {},
    });

    // Direct client against in-process northbound is heavy; instead ensure conflict detection.
    await assert.rejects(
      () =>
        registerGatewayTools(mcp, {
          exposedScopes: ["local.fake"],
          enabledAuth: false,
          registeredToolNames: new Set(["echo_text"]),
          requireToolScope: () => {},
        }),
      /conflict/i,
    );
  } finally {
    await closeAllGatewaySessions();
    setLocalMcpSources([]);
    registerMountScopes([]);
    await upstream.close();
  }
});

test("gateway rejects non-exported tool calls", async () => {
  const upstream = await startFakeUpstream();
  try {
    const source = {
      id: "fake2",
      title: "Fake2",
      scope: "local.fake2",
      upstream: { type: "http", url: upstream.url },
      upstreamAuth: { type: "none" },
      export: { allowTools: ["echo_text"], serverInstructions: "", toolOverrides: {} },
    };
    setLocalMcpSources([source]);
    registerMountScopes([source.scope]);
    await assert.rejects(() => callGatewayTool("local.fake2", "hidden_tool", {}), /not exported/);
  } finally {
    await closeAllGatewaySessions();
    setLocalMcpSources([]);
    registerMountScopes([]);
    await upstream.close();
  }
});
