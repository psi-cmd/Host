import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mcpTelemetryOptions, startTelemetry, telemetryEnabled } from "./telemetry.mjs";

test("tracing is off, and loads nothing, unless HOST_OTEL_TRACES_FILE is set", async () => {
  const env = {};
  assert.equal(telemetryEnabled(env), false);
  assert.deepEqual(mcpTelemetryOptions(env), {});
  assert.equal(await startTelemetry({ serviceName: "test", env }), null);
  assert.deepEqual(mcpTelemetryOptions({ HOST_OTEL_TRACES_FILE: "traces.jsonl" }), { openTelemetry: true });
});

// The SDK registers process-wide, so the traced exchange runs in a child process.
test("with a traces file, an MCP call's client and server spans share the handler's trace id", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-otel-"));
  const file = path.join(dir, "traces.jsonl");
  const telemetry = new URL("./telemetry.mjs", import.meta.url).href;
  const script = `
    const t = await import(${JSON.stringify(telemetry)});
    await t.startTelemetry({ serviceName: "test" });
    const { McpServer } = await import("@modelcontextprotocol/server");
    const { Client, InMemoryTransport } = await import("@modelcontextprotocol/client");
    const { z } = await import("zod");
    const server = new McpServer({ name: "s", version: "1" }, t.mcpTelemetryOptions());
    let traceId = "";
    server.registerTool("probe", { inputSchema: z.object({}) }, async () => {
      traceId = t.currentTraceId();
      return { content: [{ type: "text", text: "ok" }] };
    });
    const client = new Client({ name: "c", version: "1" }, t.mcpTelemetryOptions());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    await client.callTool({ name: "probe", arguments: { secret: "not recorded" } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    console.log(traceId);
  `;
  try {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, HOST_OTEL_TRACES_FILE: file },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const traceId = run.stdout.trim();
    assert.match(traceId, /^[0-9a-f]{32}$/);
    const spans = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const call = spans.filter((span) => span.name === "tools/call probe");
    assert.deepEqual(call.map((span) => span.kind).sort(), ["client", "server"]);
    assert.ok(call.every((span) => span.traceId === traceId && span.service === "test"));
    assert.doesNotMatch(JSON.stringify(spans), /not recorded/, "tool arguments stay out of spans");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
