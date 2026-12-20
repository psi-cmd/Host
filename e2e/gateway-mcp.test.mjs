import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import test from "node:test";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GATEWAY_MCP_FILE,
  gatewayMcpConfigPath,
  REPO_ROOT,
  describeUpstream,
  loadGatewayMcpConfigFile,
  loadOptionalGatewayMcpConfigFile,
  parseGatewayMcpConfig,
  toolAllowedByExport,
} from "../gateway/mcp/config.mjs";
import { normalizeScopeList, registerMountScopes } from "../gateway/config.mjs";
import { missingToolScopeForMcpBody, requireToolScope } from "../gateway/tools-server.mjs";
import {
  callGatewayTool,
  callGatewayToolInScopes,
  closeAllGatewaySessions,
  formatGatewayMcpHealthLog,
  getInstructionsForExposedScopes,
  listGatewayTools,
  listGatewayToolsForScope,
  probeAllGatewayMcpHealth,
  probeGatewayMcpSourceHealth,
  reloadGatewayMcpConfig,
  restartGatewayMcpSessions,
  setGatewayMcpSources,
  stdioTransportEnv,
} from "../gateway/mcp/gateway.mjs";
import { Client, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
// The fake HTTP upstreams stay on the v1 SDK: the gateway has to keep serving upstreams that have not moved.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { missingRequirement } from "../host/testing/requirements.mjs";

// Exercise the same route selection and grant check as tools/call. Direct
// callGatewayTool is for tests that need raw transport errors or no listing.
function callInScope(scope, name, args = {}) {
  const ctx = { http: { authInfo: { scopes: [scope] } } };
  return callGatewayToolInScopes(name, args, {
    exposedScopes: [scope],
    requireScope: selected => requireToolScope(ctx, selected, { enabled: true }),
  });
}

test("default gateway MCP paths remain anchored at the repository root", () => {
  const expectedConfig = fileURLToPath(new URL("../gateway_mcp.json", import.meta.url));
  assert.equal(DEFAULT_GATEWAY_MCP_FILE, expectedConfig);
  assert.equal(REPO_ROOT, path.dirname(expectedConfig));

});

test("gateway config path is the env override, else gateway_mcp.json", () => {
  assert.equal(gatewayMcpConfigPath({ env: { MCP_GATEWAY_MCP_FILE: "a.json" } }), "a.json");
  assert.equal(gatewayMcpConfigPath({ env: {} }), DEFAULT_GATEWAY_MCP_FILE);
});

test("optional gateway MCP config warns and continues when a source env variable is missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "optional-gateway-mcp-"));
  const filePath = path.join(dir, "gateway_mcp.json");
  const priorToken = process.env.FIGMA_ACCESS_TOKEN;
  delete process.env.FIGMA_ACCESS_TOKEN;
  const warnings = [];

  try {
    fs.writeFileSync(filePath, JSON.stringify({
      sources: [
        {
          id: "valid-files",
          scope: "local.files",
          upstream: { type: "http", url: "http://127.0.0.1:7101/mcp" },
        },
        {
          id: "figma-console",
          scope: "figma",
          upstream: {
            command: "npx",
            args: ["-y", "figma-console-mcp@latest"],
            env: { FIGMA_ACCESS_TOKEN: "${FIGMA_ACCESS_TOKEN}" },
          },
        },
      ],
    }));

    const config = loadOptionalGatewayMcpConfigFile(filePath, { warn: (message) => warnings.push(message) });
    assert.deepEqual(config.sources.map((source) => source.id), ["valid-files"]);
    assert.deepEqual(config.httpForwards, []);
    assert.match(warnings[0], /FIGMA_ACCESS_TOKEN/);
    assert.equal(config.filePath, filePath);
  } finally {
    if (priorToken === undefined) delete process.env.FIGMA_ACCESS_TOKEN;
    else process.env.FIGMA_ACCESS_TOKEN = priorToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseGatewayMcpConfig requires a mount scope", () => {
  assert.throws(
    () =>
      parseGatewayMcpConfig({
        sources: [{ id: "x", upstream: { type: "http", url: "http://127.0.0.1:9/mcp" } }],
      }),
    /scope/,
  );

  const retiredScope = parseGatewayMcpConfig({
    sources: [
      {
        id: "retired-scope",
        scope: "youtube.subtitles",
        upstream: { type: "http", url: "http://127.0.0.1:9/mcp" },
      },
    ],
  });
  assert.equal(retiredScope.sources[0].scope, "youtube.subtitles");
  assert.deepEqual(normalizeScopeList(["subtitle", "youtube.subtitles", "google_scholar_lab"]), []);

  assert.throws(
    () =>
      parseGatewayMcpConfig({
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
      parseGatewayMcpConfig({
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

  const ok = parseGatewayMcpConfig({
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
});

test("parseGatewayMcpConfig accepts stdio command/args/env like Cursor mcp.json", () => {
  process.env.FIGMA_ACCESS_TOKEN = "figd_test_token";
  try {
    const ok = parseGatewayMcpConfig({
      sources: [
        {
          id: "figma-console",
          scope: "figma",
          title: "Figma Console",
          ensure: { restart: true, disconnectHint: "Figma state was lost." },
          upstream: {
            command: "npx",
            args: ["-y", "figma-console-mcp@latest"],
            env: { FIGMA_ACCESS_TOKEN: "${FIGMA_ACCESS_TOKEN}", ENABLE_MCP_APPS: "true" },
          },
          export: { allowTools: ["get_figma_data"] },
        },
      ],
    });
    assert.equal(ok.sources[0].upstream.type, "stdio");
    assert.deepEqual(ok.sources[0].ensure, {
      restart: true,
      disconnectHint: "Figma state was lost.",
    });
    assert.equal(ok.sources[0].upstream.command, "npx");
    assert.deepEqual(ok.sources[0].upstream.args, ["-y", "figma-console-mcp@latest"]);
    assert.equal(ok.sources[0].upstream.env.FIGMA_ACCESS_TOKEN, "figd_test_token");
    assert.equal(ok.sources[0].upstream.env.ENABLE_MCP_APPS, "true");
    assert.equal(describeUpstream(ok.sources[0].upstream), "stdio:npx -y figma-console-mcp@latest");
    assert.equal(describeUpstream(ok.sources[0].upstream).includes("figd_"), false);
  } finally {
    delete process.env.FIGMA_ACCESS_TOKEN;
  }

  assert.throws(
    () =>
      parseGatewayMcpConfig({
        sources: [
          {
            id: "figma-console",
            scope: "figma",
            upstream: { command: "npx", args: ["-y", "figma-console-mcp@latest"] },
            upstreamAuth: { type: "bearer", token: "nope" },
          },
        ],
      }),
    /stdio upstream does not use upstreamAuth/,
  );

  assert.throws(
    () =>
      parseGatewayMcpConfig({
        sources: [
          {
            id: "bad-ensure",
            scope: "local.bad-ensure",
            ensure: { restart: true, disconnectHint: 42 },
            upstream: { command: process.execPath, args: ["upstream.mjs"] },
          },
        ],
      }),
    /ensure\.disconnectHint must be a string/,
  );
});

test("source tool request timeout is explicit, bounded, and defaults to SDK behavior", () => {
  const entry = { id: "bounded", scope: "local.bounded", upstream: { url: "http://127.0.0.1:7101/mcp" } };
  const parse = value => parseGatewayMcpConfig({ sources: [{ ...entry, ...value }] }).sources[0];
  assert.equal(parse({}).requestTimeoutMs, undefined);
  assert.equal(parse({ requestTimeoutMs: 900000 }).requestTimeoutMs, 900000);
  for (const requestTimeoutMs of [null, 0, -1, 1.5, Infinity, NaN, 2147483648, "900000"]) {
    assert.throws(() => parse({ requestTimeoutMs }), /requestTimeoutMs/);
  }
});

test("slow tool timeout preserves shared upstream state; configured longer wait succeeds without replay", async () => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const owner = {
    id: "bounded-owner", scope: "local.bounded-owner", requestTimeoutMs: 300,
    ensure: { restart: true, disconnectHint: "STATE LOST" },
    upstream: { type: "stdio", command: process.execPath, args: [fixture], env: { FAKE_STDIO_SHARED_STATE: "true" } },
    upstreamAuth: { type: "none" }, export: { allowTools: ["*"], toolOverrides: {} },
  };
  const shared = { ...owner, id: "bounded-shared", scope: "local.bounded-shared", shareUpstreamWith: owner.scope,
    requestTimeoutMs: 1, ensure: null };
  const state = async () => JSON.parse((await callGatewayTool(shared.scope, "state_stdio", {})).content[0].text);
  registerMountScopes([owner.scope, shared.scope]);
  setGatewayMcpSources([owner, shared]);
  try {
    await listGatewayToolsForScope(owner.scope);
    const before = await state();
    await assert.rejects(callGatewayTool(shared.scope, "slow_remember_stdio", { text: "late", delay: 900 }), error => {
      assert.equal(error.code, SdkErrorCode.RequestTimeout);
      assert.doesNotMatch(error.message, /STATE LOST/);
      assert.equal(error.data.timeout, 300, "shared mount uses owner timeout");
      return true;
    });
    const during = await state();
    assert.deepEqual(during, { remembered: "late", mutations: 1, pid: before.pid });
    setGatewayMcpSources([{ ...owner, requestTimeoutMs: 5000 }, shared]);
    const completed = JSON.parse((await callGatewayTool(shared.scope, "slow_remember_stdio", { text: "finished", delay: 1000 })).content[0].text);
    assert.deepEqual(completed, { remembered: "finished", mutations: 2, pid: before.pid });
    assert.deepEqual(await state(), completed, "late completion does not re-execute prior mutation");
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
  }
});

test("stdioTransportEnv restores Windows command-resolution variables", () => {
  const env = stdioTransportEnv(
    { CUSTOM: "yes" },
    { platform: "win32", env: { SystemRoot: "C:\Windows" } },
  );
  assert.equal(env.ComSpec, "C:\Windows\System32\cmd.exe");
  assert.match(env.PATHEXT, /\.EXE/);
  assert.match(env.PATHEXT, /\.CMD/);
  assert.equal(env.CUSTOM, "yes");
});

test("stdioTransportEnv preserves explicit Windows upstream overrides", () => {
  const env = stdioTransportEnv(
    { ComSpec: "D:\custom\cmd.exe", PATHEXT: ".EXE;.CMD;.FOO" },
    { platform: "win32", env: { ComSpec: "C:\Windows\System32\cmd.exe", PATHEXT: ".EXE;.CMD" } },
  );
  assert.equal(env.ComSpec, "D:\custom\cmd.exe");
  assert.equal(env.PATHEXT, ".EXE;.CMD;.FOO");
});

test("stdioTransportEnv leaves non-Windows stdio env untouched", () => {
  assert.deepEqual(stdioTransportEnv({ ONLY: "upstream" }, { platform: "linux", env: {} }), {
    ONLY: "upstream",
  });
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
  assert.deepEqual(normalizeScopeList(["local.files", "unmounted.scope"]), ["local.files"]);
  registerMountScopes([]);
});

async function startFakeUpstream({ withRunCode = false } = {}) {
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
    if (withRunCode) {
      server.registerTool(
        "run_code",
        {
          description: "JavaScript code to execute",
          inputSchema: { code: z.string(), timeout: z.number().optional() },
        },
        async ({ code, timeout }) => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({ code, timeout: timeout ?? null }),
            },
          ],
        }),
      );
    }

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
    setGatewayMcpSources([source]);

    assert.equal(getInstructionsForExposedScopes(["local.fake"]), "Use echo_text only.");

    const tools = await listGatewayToolsForScope("local.fake", { forceRefresh: true });
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "echo_text");
    assert.equal(tools[0].title, "Echo");
    assert.equal(tools[0].description, "Echo via gateway");

    const result = await callInScope("local.fake", "echo_text", { text: "hello" });
    assert.match(JSON.stringify(result), /hello/);

    const listed = await listGatewayTools({ exposedScopes: ["local.fake"], enabledAuth: false });
    assert.equal(listed.tools[0]._meta.securitySchemes, undefined);
    assert.deepEqual(listed.tools[0]._meta.gatewayMcp, { id: source.id, scope: "local.fake" });
    assert.equal(listed.scopeByTool.get("echo_text"), "local.fake");

    const authenticated = await listGatewayTools({ exposedScopes: ["local.fake"], enabledAuth: true });
    assert.deepEqual(authenticated.tools[0]._meta.securitySchemes, [
      { type: "oauth2", scopes: ["local.fake"] },
    ]);

    // A second mount that exports the same name is a conflict.
    setGatewayMcpSources([source, { ...source, id: "fake-copy", scope: "local.fake.copy" }]);
    registerMountScopes(["local.fake", "local.fake.copy"]);
    await assert.rejects(
      () => listGatewayTools({ exposedScopes: ["local.fake", "local.fake.copy"], enabledAuth: false }),
      /conflict/i,
    );
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    await upstream.close();
  }
});

test("calls use cached mount routes, skip unrelated outages and honor changed exports", async (t) => {
  const upstream = await startFakeUpstream();
  t.after(async () => {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    await upstream.close();
  });
  const owner = {
    id: "owner", scope: "owner", shareUpstreamWith: "", upstream: { type: "http", url: upstream.url },
    export: { allowTools: ["echo_text"] },
  };
  const alias = {
    id: "alias", scope: "alias", shareUpstreamWith: owner.scope,
    export: {
      allowTools: ["echo_text"],
      toolOverrides: { echo_text: { name: "say", argMap: { message: "text" } } },
    },
  };
  const down = {
    id: "down", scope: "down", upstream: { type: "http", url: "http://127.0.0.1:1/mcp" },
    export: { allowTools: ["unrelated"] },
  };
  const listTools = Client.prototype.listTools;
  let projections = 0;
  const listings = t.mock.method(Client.prototype, "listTools", async function (...args) {
    const result = await listTools.apply(this, args);
    for (const tool of result.tools) {
      const description = tool.description;
      Object.defineProperty(tool, "description", { get() { projections++; return description; } });
    }
    return result;
  });
  const exposedScopes = ["down", "owner", "alias"];
  const body = { method: "tools/call", params: { name: "say" } };
  const call = (name, scopes = exposedScopes) => callGatewayToolInScopes(name, { message: "ok" }, {
    exposedScopes: scopes,
    requireScope(scope) { assert.equal(scope, "alias"); },
  });
  setGatewayMcpSources([owner, alias, down]);
  assert.equal(missingToolScopeForMcpBody(body, [], []), "");
  assert.equal(missingToolScopeForMcpBody(body, ["owner"], exposedScopes), "alias");
  assert.equal((await call("say")).content[0].text, "ok");
  const afterCold = projections;
  assert.ok(afterCold > 0);
  assert.equal((await call("say")).content[0].text, "ok");
  assert.equal(projections, afterCold, "warm call never projects tool descriptions");
  assert.equal(listings.mock.callCount(), 1);
  assert.equal(missingToolScopeForMcpBody(body, ["alias"], exposedScopes), "");
  await assert.rejects(call("hidden_tool"), /not found/);
  await assert.rejects(listGatewayTools({ exposedScopes }), /Failed to connect/);

  const renamed = { ...alias, export: { ...alias.export, toolOverrides: {
    echo_text: { name: "speak", argMap: { message: "text" } },
  } } };
  setGatewayMcpSources([owner, renamed, down]);
  assert.equal(projections, afterCold + 1, "only the changed mount was projected");
  await assert.rejects(call("say"), /not found/);
  assert.equal((await call("speak")).content[0].text, "ok");
  assert.equal(listings.mock.callCount(), 1);

  setGatewayMcpSources([owner, renamed, { ...down, export: { allowTools: ["*"] } }]);
  await assert.rejects(call("speak"), /Failed to connect/, "an unknown wildcard could also export speak");
});

test("cold candidates load concurrently and the resolved route still requires its own grant", async (t) => {
  const upstream = await startFakeUpstream();
  const both = Promise.withResolvers();
  const timer = setTimeout(() => both.reject(new Error("catalog requests serialized")), 5000);
  t.after(async () => {
    clearTimeout(timer);
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    await upstream.close();
  });
  const sources = ["a", "b"].map(scope => ({
    id: scope, scope, upstream: { type: "http", url: upstream.url },
    export: { allowTools: ["*"] },
  }));
  setGatewayMcpSources(sources);
  const exposedScopes = ["a", "b"];
  const body = { method: "tools/call", params: { name: "hidden_tool" } };
  assert.equal(missingToolScopeForMcpBody(body, ["a"], exposedScopes), "");
  let entered = 0;
  t.mock.method(Client.prototype, "listTools", async function () {
    if (++entered === 2) both.resolve();
    await both.promise;
    return { tools: this === clients.get("a") ? [] : [{ name: "hidden_tool" }] };
  });
  const clients = new Map();
  const connect = Client.prototype.connect;
  t.mock.method(Client.prototype, "connect", function (...args) {
    clients.set(exposedScopes[clients.size], this);
    return connect.apply(this, args);
  });
  const calls = t.mock.method(Client.prototype, "request");
  const result = await callGatewayToolInScopes("hidden_tool", {}, {
    exposedScopes,
    requireScope: scope => requireToolScope({ http: { authInfo: { scopes: ["a"] } } }, scope, { enabled: true }),
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /missing required scope "b"/);
  assert.ok(!calls.mock.calls.some(call => call.arguments[0].method === "tools/call"));
  assert.equal(missingToolScopeForMcpBody(body, ["a"], exposedScopes), "b");
});

test("only a conflict on the requested name blocks a call, including collisions within one mount", async (t) => {
  const upstream = await startFakeUpstream();
  t.after(async () => {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    await upstream.close();
  });
  const owner = { id: "a", scope: "a", upstream: { type: "http", url: upstream.url }, export: { allowTools: ["*"] } };
  const shared = { id: "b", scope: "b", shareUpstreamWith: "a", export: { allowTools: ["echo_text"] } };
  setGatewayMcpSources([owner, shared]);
  const options = { exposedScopes: ["a", "b"] };
  await assert.rejects(callGatewayToolInScopes("echo_text", {}, options), /conflict/);
  assert.equal((await callGatewayToolInScopes("hidden_tool", {}, options)).content[0].text, "hidden");
  await assert.rejects(listGatewayTools(options), /conflict/);
  setGatewayMcpSources([{ ...owner, export: { toolOverrides: { echo_text: { name: "hidden_tool" } } } }]);
  await assert.rejects(callGatewayToolInScopes("hidden_tool", {}, options), /conflict/);
  await assert.rejects(listGatewayTools(options), /conflict/);
});

test("toolOverrides name and argMap remap list and call", async () => {
  const upstream = await startFakeUpstream({ withRunCode: true });
  try {
    const source = {
      id: "fake-rename",
      title: "FakeRename",
      scope: "local.rename",
      upstream: { type: "http", url: upstream.url },
      upstreamAuth: { type: "none" },
      export: {
        allowTools: ["run_code"],
        serverInstructions: "Use figma_apply.",
        toolOverrides: {
          run_code: {
            name: "figma_apply",
            title: "Figma apply",
            description: "Apply a Figma Plugin API edit. The figma global is in scope.",
            argMap: { edit: "code" },
            inputSchema: {
              type: "object",
              properties: {
                edit: { type: "string", description: "Figma Plugin API statements." },
                timeout: { type: "number", default: 5000 },
              },
              required: ["edit"],
              additionalProperties: false,
            },
          },
        },
      },
    };
    registerMountScopes([source.scope]);
    setGatewayMcpSources([source]);

    const tools = await listGatewayToolsForScope("local.rename", { forceRefresh: true });
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "figma_apply");
    assert.equal(tools[0].title, "Figma apply");
    assert.equal(tools[0].inputSchema.required[0], "edit");
    assert.equal(tools[0].inputSchema.properties.edit.type, "string");
    assert.equal(Boolean(tools[0].inputSchema.properties.code), false);

    await assert.rejects(callInScope("local.rename", "run_code"), /Tool run_code not found/);
    const result = await callInScope("local.rename", "figma_apply", {
      edit: "const rect = figma.createRectangle(); return { id: rect.id };",
      timeout: 8000,
    });
    const payload = JSON.parse(result.content[0].text);
    assert.match(payload.code, /^const rect = figma.createRectangle/);
    assert.equal(payload.timeout, 8000);
    assert.equal(payload.edit, undefined);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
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
    setGatewayMcpSources([source]);
    registerMountScopes([source.scope]);
    await assert.rejects(callInScope(source.scope, "hidden_tool"), /Tool hidden_tool not found/);
    // The direct path must enforce the allowlist even when bypassing the catalog.
    await assert.rejects(callGatewayTool(source.scope, "hidden_tool"), /not exported/);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    await upstream.close();
  }
});

test("an old warmup failure cannot evict a replacement still loading its catalog", { timeout: 10000 }, async t => {
  const upstream = await startFakeUpstream();
  t.after(async () => {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    await upstream.close();
  });
  const owner = { id: "owner", scope: "owner", upstream: { type: "http", url: upstream.url } };
  setGatewayMcpSources([owner]);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  let count = 0;
  t.mock.method(Client.prototype, "listTools", () => {
    started[count].resolve();
    return count++ === 0 ? first.promise : second.promise;
  });
  const warmup = probeAllGatewayMcpHealth();
  await started[0].promise;
  const replacement = restartGatewayMcpSessions({ scopes: "owner" });
  await started[1].promise;
  first.reject(new Error("old connection lost"));
  assert.equal((await warmup)[0].ok, false);
  second.resolve({ tools: [{ name: "hidden_tool" }] });
  assert.equal((await replacement).ok, true);
  const result = await callGatewayToolInScopes("hidden_tool", {}, { exposedScopes: ["owner"] });
  assert.equal(result.content[0].text, "hidden");
  assert.equal(count, 2);
});

test("health probe reports UP tools and DOWN unreachable sources", async () => {
  const upstream = await startFakeUpstream();
  try {
    const upSource = {
      id: "fake-health",
      title: "FakeHealth",
      scope: "local.health",
        upstream: { type: "http", url: upstream.url },
      upstreamAuth: { type: "none" },
      export: {
        allowTools: ["echo_text"],
        serverInstructions: "",
        toolOverrides: {},
      },
    };
    const downSource = {
      id: "dead",
      title: "Dead",
      scope: "local.dead",
        upstream: { type: "http", url: "http://127.0.0.1:1/mcp" },
      upstreamAuth: { type: "none" },
      export: { allowTools: ["*"], serverInstructions: "", toolOverrides: {} },
    };
    registerMountScopes([upSource.scope, downSource.scope]);
    setGatewayMcpSources([upSource, downSource]);

    const [up, down] = await probeAllGatewayMcpHealth({ timeoutMs: 2000 });
    assert.equal(up.ok, true);
    assert.deepEqual(up.tools, ["echo_text"]);
    assert.match(formatGatewayMcpHealthLog(up), /gateway MCP health \[local\.health\] UP/);

    assert.equal(down.ok, false);
    assert.match(down.error, /Failed to connect|ECONNREFUSED|timed out/i);
    assert.match(formatGatewayMcpHealthLog(down), /gateway MCP health \[local\.dead\] DOWN/);

    const solo = await probeGatewayMcpSourceHealth(upSource, { timeoutMs: 2000 });
    assert.equal(solo.ok, true);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    await upstream.close();
  }
});

test("gateway lists and calls a stdio upstream", async () => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const source = {
    id: "fake-stdio",
    title: "FakeStdio",
    scope: "local.stdio",
    upstream: {
      type: "stdio",
      command: process.execPath,
      args: [fixture],
      env: {},
      cwd: "",
    },
    upstreamAuth: { type: "none" },
    export: { allowTools: ["echo_stdio"], serverInstructions: "stdio echo", toolOverrides: {} },
  };
  registerMountScopes([source.scope]);
  setGatewayMcpSources([source]);
  try {
    const tools = await listGatewayToolsForScope("local.stdio", { forceRefresh: true });
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "echo_stdio");
    const result = await callInScope("local.stdio", "echo_stdio", { text: "hi" });
    assert.match(JSON.stringify(result), /stdio:hi/);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
  }
});

test("a media-style scope shares its owner's process but exposes only its own tools", async (t) => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-mcp-shared-"));
  const starts = path.join(dir, "starts.txt");
  const upstream = {
    command: process.execPath,
    args: [fixture],
    env: { FAKE_STDIO_SHARED_STATE: "true", FAKE_STDIO_START_FILE: starts },
  };
  const { sources } = parseGatewayMcpConfig({ sources: [
    {
      id: "owner", scope: "local.owner", upstream,
      export: { allowTools: ["remember_stdio"] },
    },
    {
      id: "media", scope: "local.media", shareUpstreamWith: "local.owner", upstream,
      export: { allowTools: ["recall_stdio"] },
    },
  ] });
  registerMountScopes(sources.map((source) => source.scope));
  setGatewayMcpSources(sources);
  try {
    const listings = t.mock.method(Client.prototype, "listTools");
    const [health, mediaTools] = await Promise.all([
      probeAllGatewayMcpHealth(),
      listGatewayToolsForScope("local.media"),
    ]);
    assert.equal(listings.mock.callCount(), 1);
    assert.deepEqual(health.map(row => row.tools), [["remember_stdio"], ["recall_stdio"]]);
    assert.deepEqual(mediaTools.map((tool) => tool.name), ["recall_stdio"]);
    await callInScope("local.owner", "remember_stdio", { text: "same-process" });
    const result = await callInScope("local.media", "recall_stdio", {});
    assert.match(result.content[0].text, /^same-process:\d+$/);
    assert.equal(fs.readFileSync(starts, "utf8").trim().split(/\r?\n/).length, 1);
    await assert.rejects(
      () => callInScope("local.media", "remember_stdio", { text: "forbidden" }),
      /Tool remember_stdio not found/,
    );
    const restarted = await restartGatewayMcpSessions({ scopes: "local.media" });
    assert.equal(restarted.ok, true);
    assert.deepEqual(restarted.health.map(row => row.scope), ["local.media"]);
    assert.equal(fs.readFileSync(starts, "utf8").trim().split(/\r?\n/).length, 2);
    assert.deepEqual((await listGatewayToolsForScope("local.owner")).map(tool => tool.name), ["remember_stdio"]);
    await restartGatewayMcpSessions({ scopes: ["local.media", "local.owner"] });
    assert.equal(fs.readFileSync(starts, "utf8").trim().split(/\r?\n/).length, 3);
    assert.equal(listings.mock.callCount(), 3);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a sharing scope forwards its upstreamMeta as tools/call _meta", async () => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const upstream = { command: process.execPath, args: [fixture], env: { FAKE_STDIO_SHARED_STATE: "true" } };
  const realm = { "host/realm": { name: "lab", workspace: { on: "windows-bash", cwd: "C:/lab" } } };
  const { sources } = parseGatewayMcpConfig({ sources: [
    { id: "owner", scope: "local.owner", upstream, export: { allowTools: ["meta_stdio"] } },
    {
      id: "lab", scope: "local.lab", shareUpstreamWith: "local.owner", upstream,
      upstreamMeta: realm, export: { allowTools: ["meta_stdio"] },
    },
  ] });
  assert.equal(sources[0].upstreamMeta, null);
  registerMountScopes(sources.map((source) => source.scope));
  setGatewayMcpSources(sources);
  try {
    const owner = await callInScope("local.owner", "meta_stdio", {});
    assert.equal(JSON.parse(owner.content[0].text)?.["host/realm"], undefined);
    const lab = await callInScope("local.lab", "meta_stdio", {});
    assert.deepEqual(JSON.parse(lab.content[0].text)["host/realm"], realm["host/realm"]);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
  }
  assert.throws(
    () => parseGatewayMcpConfig({ sources: [{ id: "bad", scope: "local.bad", upstream, upstreamMeta: [] }] }),
    /upstreamMeta must be an object/,
  );
});

test("gateway automatically respawns a stdio upstream after it exits", async () => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-mcp-ensure-"));
  const startFile = path.join(dir, "starts.txt");
  const source = {
    id: "restarting-stdio",
    title: "RestartingStdio",
    scope: "local.restarting-stdio",
    ensure: {
      restart: true,
      disconnectHint: "The fake upstream lost its in-process state.",
    },
    upstream: {
      type: "stdio",
      command: process.execPath,
      args: [fixture],
      env: { FAKE_STDIO_ENABLE_CRASH: "true", FAKE_STDIO_START_FILE: startFile },
      cwd: "",
    },
    upstreamAuth: { type: "none" },
    export: {
      allowTools: ["echo_stdio", "crash_stdio"],
      serverInstructions: "restarting stdio",
      toolOverrides: {},
    },
  };
  registerMountScopes([source.scope]);
  setGatewayMcpSources([source]);
  try {
    await assert.rejects(() => callGatewayTool(source.scope, "crash_stdio", {}), (error) => {
      assert.equal(error.code, SdkErrorCode.ConnectionClosed);
      assert.match(error.message, /Connection closed/);
      assert.match(error.message, /lost its in-process state/);
      return true;
    });

    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      (!fs.existsSync(startFile) || fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/).length < 2)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/).length, 2);

    const tools = await listGatewayToolsForScope(source.scope, { forceRefresh: true });
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ["crash_stdio", "echo_stdio"],
    );
    const result = await callGatewayTool(source.scope, "echo_stdio", { text: "after-crash" });
    assert.match(JSON.stringify(result), /stdio:after-crash/);

    await closeAllGatewaySessions();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/).length, 2);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an ensured stdio catalog timeout only recycles a cold upstream", async (t) => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-mcp-timeout-ensure-"));
  const startFile = path.join(dir, "starts.txt");
  const reserved = net.createServer();
  await new Promise((resolve) => reserved.listen(0, "127.0.0.1", resolve));
  const port = reserved.address().port;
  await new Promise((resolve) => reserved.close(resolve));
  const source = {
    id: "timeout-stdio",
    title: "TimeoutStdio",
    scope: "local.timeout-stdio",
    ensure: {
      restart: true,
      disconnectHint: "The timed-out upstream lost its in-process state.",
    },
    upstream: {
      type: "stdio",
      command: process.execPath,
      args: [fixture],
      env: { FAKE_STDIO_START_FILE: startFile, FAKE_STDIO_BIND_PORT: String(port) },
      cwd: "",
    },
    upstreamAuth: { type: "none" },
    export: {
      allowTools: ["echo_stdio"],
      serverInstructions: "timeout stdio",
      toolOverrides: {},
    },
  };
  const originalListTools = Client.prototype.listTools;
  const timeoutError = () => new SdkError(SdkErrorCode.RequestTimeout, "Request timed out", { timeout: 60_000 });
  let listCalls = 0;
  let listOverride = () => Promise.reject(timeoutError());
  Client.prototype.listTools = function listToolsWithInjectedTimeouts(...args) {
    listCalls += 1;
    return listOverride ? listOverride() : originalListTools.apply(this, args);
  };

  registerMountScopes([source.scope]);
  setGatewayMcpSources([source]);
  try {
    const attempts = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        listGatewayToolsForScope(source.scope, { forceRefresh: true }),
      ),
    );
    assert.equal(listCalls, 1, "concurrent first listings join the same refresh");
    assert.equal(attempts.every((attempt) => attempt.status === "rejected"), true);
    for (const attempt of attempts) {
      assert.equal(attempt.reason.code, SdkErrorCode.RequestTimeout);
      assert.match(attempt.reason.message, /lost its in-process state/);
    }

    // A concurrent caller must wait while the old process still owns the port.
    const oldPid = Number(fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/)[0]);
    const nextCall = callGatewayTool(source.scope, "echo_stdio", { text: "after-timeout" })
      .then((value) => ({ value }), (error) => ({ error }));
    const exitDeadline = Date.now() + 8_000;
    const oldProcessAlive = () => {
      try { process.kill(oldPid, 0); return true; }
      catch { return false; }
    };
    while (oldProcessAlive() && Date.now() < exitDeadline) {
      assert.equal(fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/).length, 1);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(oldProcessAlive(), false, "the old stdio child did not exit");
    const nextResult = await nextCall;
    assert.ifError(nextResult.error);
    assert.match(JSON.stringify(nextResult.value), /stdio:after-timeout/);

    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      (!fs.existsSync(startFile) || fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/).length < 2)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/).length, 2);

    listOverride = null;
    const tools = await listGatewayToolsForScope(source.scope, { forceRefresh: true });
    assert.deepEqual(tools.map((tool) => tool.name), ["echo_stdio"]);

    const refresh = Promise.withResolvers();
    listOverride = () => refresh.promise;
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31_000 });
    const beforeRefresh = listCalls;
    const cached = await Promise.all(Array.from({ length: 4 }, () => listGatewayToolsForScope(source.scope)));
    assert.deepEqual(cached, Array(4).fill(tools), "all callers receive the catalog while refresh is pending");
    const forced = listGatewayToolsForScope(source.scope, { forceRefresh: true });
    const health = await probeGatewayMcpSourceHealth(source, { timeoutMs: 30 });
    assert.equal(health.ok, false, "a health probe still reports the timeout");
    refresh.reject(timeoutError());
    assert.deepEqual(await forced, tools, "the previous catalog survives the refresh timeout");
    assert.deepEqual(await listGatewayToolsForScope(source.scope), tools);
    assert.equal(listCalls, beforeRefresh + 1, "one shared refresh and no immediate retry");
    assert.equal(fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/).length, 2, "the warm child stays alive");
    const stillRunning = await callGatewayTool(source.scope, "echo_stdio", { text: "after-warm-timeout" });
    assert.match(JSON.stringify(stillRunning), /stdio:after-warm-timeout/);
  } finally {
    Client.prototype.listTools = originalListTools;
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensured stdio upstream retries after a temporarily occupied port", async () => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-mcp-retry-ensure-"));
  const startFile = path.join(dir, "starts.txt");
  const occupied = net.createServer();
  await new Promise((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const source = {
    id: "retry-stdio",
    title: "RetryStdio",
    scope: "local.retry-stdio",
    ensure: { restart: true },
    upstream: {
      type: "stdio",
      command: process.execPath,
      args: [fixture],
      env: { FAKE_STDIO_START_FILE: startFile, FAKE_STDIO_BIND_PORT: String(occupied.address().port) },
      cwd: "",
    },
    upstreamAuth: { type: "none" },
    export: { allowTools: ["echo_stdio"], serverInstructions: "retry stdio", toolOverrides: {} },
  };
  registerMountScopes([source.scope]);
  setGatewayMcpSources([source]);
  try {
    const deadline = Date.now() + 8_000;
    while (!fs.existsSync(startFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fs.existsSync(startFile), true, "first startup did not run");
    const firstPid = Number(fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/)[0]);
    const firstProcessAlive = () => {
      try { process.kill(firstPid, 0); return true; }
      catch { return false; }
    };
    while (firstProcessAlive() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(firstProcessAlive(), false, "first startup did not fail on the occupied port");
    await new Promise((resolve) => occupied.close(resolve));

    let starts = 1;
    const retryDeadline = Date.now() + 10_000;
    while (starts < 2 && Date.now() < retryDeadline) {
      starts = fs.readFileSync(startFile, "utf8").trim().split(/\r?\n/).length;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(starts, 2, "Host did not retry after the port became available");
    const result = await callGatewayTool(source.scope, "echo_stdio", { text: "recovered" });
    assert.match(JSON.stringify(result), /stdio:recovered/);
  } finally {
    if (occupied.listening) await new Promise((resolve) => occupied.close(resolve));
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("js-shell stdio mount exposes native host_apply with an edit argument", async (t) => {
  const fixture = fileURLToPath(new URL("../host/mcp.mjs", import.meta.url));
  const mailTestDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-gateway-mail-"));
  const source = {
    id: "js-shell",
    title: "Host Console",
    scope: "host",
    upstream: {
      type: "stdio",
      command: process.execPath,
      args: [fixture],
      env: {
        HOST_MAIL_STORE_FILE: path.join(mailTestDir, "mail.jsonl"),
        HOST_APPLY_LOG_FILE: path.join(mailTestDir, "apply.jsonl"),
      },
      cwd: "",
    },
    upstreamAuth: { type: "none" },
    export: {
      allowTools: ["README_FIRST", "host_apply"],
      serverInstructions: "Use host_apply.",
      toolOverrides: {
        host_apply: {
          inputSchema: {
            type: "object",
            properties: {
              edit: {
                type: "string",
                description:
                  "JavaScript where strings have seek(patterns, { maxChars? }), with optional first-column bang raw cells ending at ! <EOF>.",
              },
            },
            required: ["edit"],
          },
        },
      },
    },
  };
  registerMountScopes([source.scope]);
  setGatewayMcpSources([source]);
  try {
    const tools = await listGatewayToolsForScope("host", { forceRefresh: true });
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["README_FIRST", "host_apply"],
    );
    const apply = tools.find((tool) => tool.name === "host_apply");
    const readme = tools.find((tool) => tool.name === "README_FIRST");
    assert.equal(apply.inputSchema.required[0], "edit");
    assert.equal(Boolean(apply.inputSchema.properties.code), false);
    assert.match(apply.inputSchema.properties.edit.description, /bang raw cells/);
    assert.match(apply.inputSchema.properties.edit.description, /seek\(patterns/);
    assert.equal(readme.inputSchema.properties.id.type, "string");

    const skill = await callInScope("host", "README_FIRST", {});
    const skillText = JSON.stringify(skill);
    const readmeFlow = skillText.match(/Host flow id: (h[0-9a-f]{8})/)?.[1];
    assert.match(readmeFlow, /^h[0-9a-f]{8}$/);
    assert.match(skillText, /README status: full/);
    assert.match(skillText, /Pinned invariants/);
    assert.match(skillText, /host\.ns/);
    assert.match(skillText, /host\.observe\.image/);
    assert.match(skillText, /seek\(patterns/);
    assert.match(skillText, /host\.doc/);
    assert.match(skillText, /host\.elevated\.list/);
    assert.match(skillText, /### Installed/);
    assert.doesNotMatch(skillText, /\{\{[#/]?host_/);
    assert.doesNotMatch(skillText, /\{\{elevated_catalog\}\}/);
    assert.doesNotMatch(skillText, /Write tools \(live catalog\)/);
    assert.doesNotMatch(skillText, /persistent realm/);
    assert.doesNotMatch(skillText, /persist \(opt-in\)/);

    const compactReadme = await callInScope("host", "README_FIRST", { id: readmeFlow });
    const compactReadmeText = JSON.stringify(compactReadme);
    assert.match(compactReadmeText, /pinned invariants only/);
    assert.match(compactReadmeText, /Pinned invariants/);
    const pinnedSection = skill.content[0].text.match(/## Pinned invariants\n[\s\S]*?(?=\n## )/)?.[0].trim();
    assert.ok(pinnedSection, "the full manual has a separate pinned section");
    assert.equal(compactReadme.content[0].text.split("\n\n").slice(1).join("\n\n"), pinnedSection);
    assert.doesNotMatch(compactReadmeText, /console\.log\(r\.stdout\)/);

    const topicResult = await callInScope("host", "host_apply", {
      id: readmeFlow,
      edit: 'return { tasks: host.doc("tasks"), messaging: host.doc("messaging") };',
    });
    const topicPayload = JSON.parse(topicResult.content[0].text);
    assert.equal(topicPayload.id, readmeFlow);
    assert.match(topicPayload.value.tasks, /producerFlowId/);
    assert.match(topicPayload.value.messaging, /mail:\[\{from,text\}\]/);

    const onboardedApply = await callInScope("host", "host_apply", {
      id: readmeFlow,
      edit: "return { flow: host.id, onboarded: true };",
    });
    const onboardedPayload = JSON.parse(onboardedApply.content[0].text);
    assert.equal(onboardedPayload.id, readmeFlow);
    assert.equal(onboardedPayload.value.onboarded, true);

    const result = await callInScope("host", "host_apply", {
      edit: "return { ping: true, kind: host.kind, flow: host.id };",
    });
    const payload = JSON.parse(result.content[0].text);
    assert.match(payload.id, /^h[0-9a-f]{8}$/);
    assert.equal(payload.value.ping, true);
    assert.equal(payload.value.flow, payload.id);

    const again = await callInScope("host", "host_apply", {
      id: payload.id,
      edit: "return { flow: host.id };",
    });
    const resumed = JSON.parse(again.content[0].text);
    assert.equal(resumed.id, payload.id);
    assert.equal(resumed.value.flow, payload.id);

    const peer = await callInScope("host", "host_apply", {
      edit: `return host.message(${JSON.stringify(payload.id)}, "gateway peer correction");`,
    });
    const peerPayload = JSON.parse(peer.content[0].text);
    assert.deepEqual(peerPayload.value, { from: peerPayload.id, to: payload.id, queued: true });
    const withMessage = await callInScope("host", "host_apply", {
      id: payload.id,
      edit: "return { flow: host.id, afterPeer: true };",
    });
    const withMessagePayload = JSON.parse(withMessage.content[0].text);
    assert.equal(withMessagePayload.value.afterPeer, true);
    assert.deepEqual(withMessagePayload.mail, [{ from: peerPayload.id, text: "gateway peer correction" }]);

    const sought = await callInScope("host", "host_apply", {
      id: payload.id,
      edit: `return ${JSON.stringify(`${"before\n".repeat(80)}gateway needle\n${"after\n".repeat(80)}`)}.seek("gateway needle", { maxChars: 300 });`,
    });
    const soughtPayload = JSON.parse(sought.content[0].text);
    assert.match(soughtPayload.value, /gateway needle/);
    assert.ok(soughtPayload.value.length <= 300);

    // The raw bang cell runs on windows-bash; without Git Bash this part is
    // reported as a diagnostic instead of failing the rest of the test.
    const bashMissing = missingRequirement("git-bash");
    if (bashMissing) t.diagnostic(`windows-bash raw bang skipped: ${bashMissing}`);
    if (process.platform === "win32" && !bashMissing) {
      const rawSource = [
        "! windows-bash run shot",
        "printf '%s\\n' \"$(pwd)\" '${literal}' `printf raw`",
        "! <EOF>",
        "return { status: shot.status, stdout: shot.stdout };",
      ].join("\n");
      const rawResult = await callInScope("host", "host_apply", { edit: rawSource });
      const rawPayload = JSON.parse(rawResult.content[0].text);
      assert.equal(rawPayload.value.status, 0);
      assert.match(rawPayload.value.stdout, /\$\{literal\}/);
      assert.match(rawPayload.value.stdout, /raw/);
    }

    const pngBytes = [
      ...Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    ];
    const pictured = await callInScope("host", "host_apply", {
      edit: `return await host.observe.image(Uint8Array.from(${JSON.stringify(pngBytes)}));`,
    });
    assert.equal(pictured.content[0].type, "text");
    assert.equal(pictured.content[1].type, "image");
    assert.equal(pictured.content[1].mimeType, "image/png");
    const picturedPayload = JSON.parse(pictured.content[0].text);
    assert.equal(picturedPayload.value.observe, "image");
    assert.doesNotMatch(pictured.content[0].text, /iVBORw0KGgo/);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    fs.rmSync(mailTestDir, { recursive: true, force: true });
  }
});

test("restartGatewayMcpSessions respawns a stdio upstream without dropping the catalog", async () => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const source = {
    id: "fake-stdio",
    title: "FakeStdio",
    scope: "local.stdio",
    upstream: {
      type: "stdio",
      command: process.execPath,
      args: [fixture],
      env: {},
      cwd: "",
    },
    upstreamAuth: { type: "none" },
    export: { allowTools: ["echo_stdio"], serverInstructions: "stdio echo", toolOverrides: {} },
  };
  registerMountScopes([source.scope]);
  setGatewayMcpSources([source]);
  try {
    const first = await callInScope("local.stdio", "echo_stdio", { text: "one" });
    assert.match(JSON.stringify(first), /stdio:one/);
    const restarted = await restartGatewayMcpSessions({ scopes: "local.stdio" });
    assert.equal(restarted.ok, true);
    assert.equal(restarted.reloaded[0].scope, "local.stdio");
    const second = await callInScope("local.stdio", "echo_stdio", { text: "two" });
    assert.match(JSON.stringify(second), /stdio:two/);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
  }
});

test("reloadGatewayMcpConfig rereads a file and keeps mounts on invalid JSON", async () => {
  const fixture = fileURLToPath(new URL("../host/testing/fake-stdio-mcp.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-mcp-reload-"));
  const filePath = path.join(dir, "gateway_mcp.json");
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      sources: [
        {
          id: "fake-stdio",
          scope: "local.stdio",
          upstream: { command: process.execPath, args: [fixture] },
          export: { allowTools: ["echo_stdio"] },
        },
      ],
    }),
  );
  try {
    const loaded = await reloadGatewayMcpConfig({ filePath });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.sources[0].scope, "local.stdio");
    const echoed = await callInScope("local.stdio", "echo_stdio", { text: "file" });
    assert.match(JSON.stringify(echoed), /stdio:file/);

    assert.equal((await reloadGatewayMcpConfig({ filePath })).ok, true, "an unchanged file reloads cleanly");

    fs.writeFileSync(filePath, "{ not json");
    await assert.rejects(() => reloadGatewayMcpConfig({ filePath }), /Kept existing gateway MCP mounts/);
    const still = await callInScope("local.stdio", "echo_stdio", { text: "still" });
    assert.match(JSON.stringify(still), /stdio:still/);
  } finally {
    await closeAllGatewaySessions();
    setGatewayMcpSources([]);
    registerMountScopes([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
