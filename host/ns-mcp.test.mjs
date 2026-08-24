import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  closeAllHostMcpClients,
  parseHostMcpConfig,
  setHostMcpConfigForTest,
} from "./ns-mcp.mjs";
import { closeAllHostSessions, HostEditError, runHostEdit } from "./runtime.mjs";

const fakeStdio = fileURLToPath(new URL("../test/gateway/fixtures/fake-stdio-mcp.mjs", import.meta.url));

test("parseHostMcpConfig accepts Cursor stdio/url and Codex header aliases", () => {
  const parsed = parseHostMcpConfig(
    {
      mcpServers: {
        local: { command: "node", args: ["server.mjs"], cwd: "mcp", env: { A: "1" } },
        remote: {
          url: "http://127.0.0.1:8787/mcp",
          http_headers: { "X-From": "codex" },
          headers: { "X-From": "cursor" },
          README_FIRST: "skills/system/SKILL.md",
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
  assert.equal(parsed[1].readmeFirst, path.resolve("/tmp/host-mcp", "skills/system/SKILL.md"));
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

test("README_FIRST latch exposes the full catalog but gates calls per flow and skill digest", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "host-mcp-readme-"));
  const skill = path.join(dir, "SKILL.md");
  await fs.writeFile(skill, "# Skill v1\nRead me first.\n", "utf8");
  await setHostMcpConfigForTest({
    mcpServers: {
      fake: { command: process.execPath, args: [fakeStdio], README_FIRST: skill },
    },
  });
  try {
    const first = await runHostEdit(`
const tools = await host.ns.mcp.fake.list();
let before = "";
try { await host.ns.mcp.fake.call("echo_stdio", { text: "blocked" }); } catch (error) { before = error.message; }
const manual = await host.ns.mcp.fake.call("README_FIRST", {});
const after = await host.ns.mcp.fake.call("echo_stdio", { text: "ok" });
return { names: tools.map((tool) => tool.name), before, manual, after };
`);
    assert.deepEqual(first.value.names, ["README_FIRST", "echo_stdio"]);
    assert.match(first.value.before, /requires README_FIRST/);
    assert.equal(first.value.manual, "# Skill v1\nRead me first.\n");
    assert.equal(first.value.after, "stdio:ok");

    const otherFlow = await runHostEdit(`
let error = "";
try { await host.ns.mcp.fake.call("echo_stdio", { text: "other" }); } catch (err) { error = err.message; }
return { error };
`);
    assert.match(otherFlow.value.error, /requires README_FIRST/);

    await fs.writeFile(skill, "# Skill v2\nRules changed.\n", "utf8");
    const stale = await runHostEdit(`
let error = "";
try { await host.ns.mcp.fake.call("echo_stdio", { text: "stale" }); } catch (err) { error = err.message; }
const manual = await host.ns.mcp.fake.call("README_FIRST", {});
const after = await host.ns.mcp.fake.call("echo_stdio", { text: "fresh" });
return { error, manual, after };
`, { id: first.id });
    assert.match(stale.value.error, /requires README_FIRST/);
    assert.equal(stale.value.manual, "# Skill v2\nRules changed.\n");
    assert.equal(stale.value.after, "stdio:fresh");

    await runHostEdit(`await host.close(); return { closed: true };`, { id: first.id });
    const afterClose = await runHostEdit(`
let error = "";
try { await host.ns.mcp.fake.call("echo_stdio", { text: "closed" }); } catch (err) { error = err.message; }
return { error };
`, { id: first.id });
    assert.match(afterClose.value.error, /requires README_FIRST/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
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
