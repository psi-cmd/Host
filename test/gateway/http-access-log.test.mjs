import assert from "node:assert/strict";
import test from "node:test";
import { registerMountScopes } from "../../config.mjs";
import { formatHttpAccessLine, summarizeHttpAccess } from "../../gateway/logging/http-access-log.mjs";

test("summarizeHttpAccess captures probe fields without Authorization value", () => {
  registerMountScopes(["subagent"]);
  try {
    const req = {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
      originalUrl: "/.well-known/oauth-protected-resource/mcp?scope=subagent",
      url: "/.well-known/oauth-protected-resource/mcp?scope=subagent",
      query: { scope: "subagent" },
      body: undefined,
      headers: {
        "user-agent": "OpenAI-MCP-Probe",
        authorization: "Bearer secret-token",
        "cf-connecting-ip": "1.2.3.4",
        "cf-ray": "abc123",
      },
      socket: { remoteAddress: "162.158.137.12" },
    };
    const res = {
      statusCode: 200,
      getHeader(name) {
        if (String(name).toLowerCase() === "www-authenticate") {
          return 'Bearer scope="subagent", resource_metadata="https://home.example.com/.well-known/oauth-protected-resource/mcp?scope=subagent"';
        }
        return undefined;
      },
    };

    const entry = summarizeHttpAccess(req, res, { ms: 12 });
    assert.equal(entry.auth, true);
    assert.deepEqual(entry.scopes, ["subagent"]);
    assert.equal(entry.ua, "OpenAI-MCP-Probe");
    assert.equal(entry.cfConnectingIp, "1.2.3.4");
    assert.match(entry.wwwAuthenticate, /scope="subagent"/);
    assert.equal(JSON.stringify(entry).includes("secret-token"), false);

    const line = formatHttpAccessLine(entry);
    assert.match(line, /mcp-http 200 GET \/\.well-known\/oauth-protected-resource\/mcp\?scope=subagent/);
    assert.match(line, /scopes=subagent/);
    assert.match(line, /auth=yes/);
    assert.equal(line.includes("secret-token"), false);
  } finally {
    registerMountScopes([]);
  }
});

test("summarizeHttpAccess records JSON-RPC methods from initialize body", () => {
  const req = {
    method: "POST",
    path: "/mcp",
    originalUrl: "/mcp?scope=subagent",
    query: { scope: "subagent" },
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    },
    headers: { "user-agent": "openai" },
    socket: { remoteAddress: "127.0.0.1" },
  };
  const res = { statusCode: 200, getHeader() {} };
  const entry = summarizeHttpAccess(req, res, { ms: 3 });
  assert.deepEqual(entry.rpc, ["initialize"]);
  assert.equal(entry.auth, false);
});
