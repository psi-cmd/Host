import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parseGatewayMcpConfig } from "../gateway/mcp/config.mjs";
import { hostGatewayMount } from "../host/gateway-mount.mjs";
import { parseHostMcpConfig } from "../host/ns-mcp.mjs";

const read = (name) => JSON.parse(fs.readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

test("gateway_mcp.example.json is a valid gateway config on top of the built-in Host mount", () => {
  const errors = [];
  const config = parseGatewayMcpConfig(read("gateway_mcp.example.json"), {
    filePath: "gateway_mcp.example.json",
    onSourceError: (error) => errors.push(error),
    defaults: hostGatewayMount({ env: {} }),
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(config.sources.map((source) => source.scope), ["host", "notes", "notes.write"]);
  assert.deepEqual(config.httpForwards.map((forward) => forward.path), ["/host-link"]);
  const [, notes, writer] = config.sources;
  assert.equal(writer.shareUpstreamWith, notes.scope);
  assert.deepEqual(writer.upstream, notes.upstream);
});

test("host_mcp.example.json is a valid Host MCP config", () => {
  const servers = parseHostMcpConfig(read("host_mcp.example.json"));
  assert.deepEqual(servers.map((server) => [server.name, server.type]), [["example-http", "http"], ["example-stdio", "stdio"]]);
});
