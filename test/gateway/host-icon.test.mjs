import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createJsShellMcpServer } from "../../host/mcp.mjs";
import { HOST_ICON_FILE, HOST_ICON_PATH, hostIcons } from "../../host-brand.mjs";

const png = fs.readFileSync(HOST_ICON_FILE);

test("Host icon is a single transparent 64px PNG for any theme", () => {
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 64);
  assert.equal(png.readUInt32BE(20), 64);
  assert.equal(png[25], 6); // RGBA
  const embedded = hostIcons();
  assert.deepEqual(embedded, [{
    src: "data:image/png;base64," + png.toString("base64"),
    mimeType: "image/png",
    sizes: ["64x64"],
  }]);
  assert.deepEqual(hostIcons("http://localhost:10820/"), embedded);
});

test("direct Host MCP advertises the embedded icon", async (t) => {
  const server = createJsShellMcpServer();
  const client = new Client({ name: "icon-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  assert.deepEqual(client.getServerVersion().icons, hostIcons());
});

test("HTTP gateway serves public image bytes and advertises HTTPS URL", { timeout: 15000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "host-icon-test-"));
  const config = path.join(temp, "gateway_mcp.json");
  fs.writeFileSync(config, '{"sources":[]}');
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../server.mjs", import.meta.url))], {
    cwd: temp,
    env: {
      ...process.env,
      HOST_HOME: temp,
      HOST_SECRETS_FILE: path.join(temp, "no-secrets.env"),
      HOST: "127.0.0.1",
      PORT: "0",
      MCP_GATEWAY_MCP_FILE: config,
      MCP_REQUIRE_AUTH: "true",
      MCP_AUTH_PASSCODE: "icon-test",
      MCP_PUBLIC_ORIGIN: "https://host.example.test",
      MCP_LOOPBACK_ENABLED: "false",
      MCP_PAGE_BRIDGE_ENABLED: "false",
      MCP_HTTP_LOG_ENABLED: "false",
      MCP_HTTP_LOG_CONSOLE: "false",
      MCP_OAUTH_STORE_FILE: path.join(temp, "oauth.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    fs.rmSync(temp, { recursive: true, force: true });
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const deadline = Date.now() + 10000;
  let baseUrl;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, output);
    const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/);
    if (match) { baseUrl = match[1]; break; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(baseUrl, output);
  const response = await fetch(baseUrl + HOST_ICON_PATH);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^image\/png/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);

  const initialize = await fetch(baseUrl + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: {
        protocolVersion: "2025-11-25", capabilities: {},
        clientInfo: { name: "icon-test", version: "1.0.0" },
      },
    }),
  });
  assert.equal(initialize.status, 200, await initialize.clone().text());
  assert.deepEqual((await initialize.json()).result.serverInfo.icons, [{
    src: "https://host.example.test" + HOST_ICON_PATH,
    mimeType: "image/png",
    sizes: ["64x64"],
  }]);
});
