import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  closeAllHostMcpClients,
  parseHostMcpConfig,
  setHostMcpConfigForTest,
} from "../host-mcp.mjs";
import { closeAllHostSessions, HostEditError, runHostEdit } from "../js-shell-runtime.mjs";

const fakeStdio = fileURLToPath(new URL("./fixtures/fake-stdio-mcp.mjs", import.meta.url));

test("parseHostMcpConfig accepts Cursor stdio/url and Codex header aliases", () => {
  const parsed = parseHostMcpConfig(
    {
      mcpServers: {
        local: { command: "node", args: ["server.mjs"], cwd: "mcp", env: { A: "1" } },
        remote: {
          url: "http://127.0.0.1:8787/mcp",
          http_headers: { "X-From": "codex" },
          headers: { "X-From": "cursor" },
        },
        skipped: { command: "nope", enabled: false },
      },
    },
    { configDir: "/tmp/host-mcp" },
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].type, "stdio");
  assert.equal(parsed[0].command, "node");
  assert.match(parsed[0].cwd.replaceAll("\\", "/"), /\/mcp$/);
  assert.deepEqual(parsed[0].env, { A: "1" });
  assert.equal(parsed[1].type, "http");
  assert.equal(parsed[1].url, "http://127.0.0.1:8787/mcp");
  assert.equal(parsed[1].headers["X-From"], "cursor");
});

test("parseHostMcpConfig rejects mixed command+url and sse", () => {
  assert.throws(
    () => parseHostMcpConfig({ mcpServers: { bad: { command: "node", url: "http://127.0.0.1/mcp" } } }),
    /command or url/,
  );
  assert.throws(
    () => parseHostMcpConfig({ mcpServers: { bad: { type: "sse", url: "http://127.0.0.1/mcp" } } }),
    /sse/,
  );
});

test("host.ns.mcp lists and calls a stdio MCP server; host.close does not drop it", async () => {
  await setHostMcpConfigForTest({
    mcpServers: {
      fake: {
        command: process.execPath,
        args: [fakeStdio],
      },
    },
  });
  try {
    const first = await runHostEdit(`
const names = Object.keys(host.ns.mcp);
const tools = await host.ns.mcp.fake.list();
const echoed = await host.ns.mcp.fake.call("echo_stdio", { text: "hi" });
await host.close();
return { names, toolNames: tools.map((t) => t.name), echoed };
`);
    assert.deepEqual(first.value.names, ["fake"]);
    assert.deepEqual(first.value.toolNames, ["echo_stdio"]);
    assert.equal(first.value.echoed, "stdio:hi");

    const second = await runHostEdit(`return { echoed: await host.ns.mcp.fake.call("echo_stdio", { text: "again" }) };`, {
      id: first.id,
    });
    assert.equal(second.value.echoed, "stdio:again");
  } finally {
    await closeAllHostSessions("test done");
    await setHostMcpConfigForTest(null);
    await closeAllHostMcpClients();
  }
});

test("unknown host.ns.mcp server is rejected", async () => {
  await setHostMcpConfigForTest({ mcpServers: {} });
  try {
    await assert.rejects(() => runHostEdit("return host.ns.mcp.nope;"), HostEditError);
  } finally {
    await setHostMcpConfigForTest(null);
  }
});
