import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import {
  newClaudeChannelId,
  readClaudeChannelRegistration,
  sendClaudeChannelWake,
} from "./claude-channel-registry.mjs";
import { createClaudeChannelMcpServer, startClaudeChannelWakeServer } from "./claude-channel-server.mjs";

test("Claude channel MCP advertises the channel capability and pairing instructions", async () => {
  const channelId = "cc_channel_TEST123";
  const { server } = createClaudeChannelMcpServer({ channelId });
  const client = new Client({ name: "claude-code-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    assert.deepEqual(client.getServerCapabilities().experimental, { "claude/channel": {} });
    assert.match(client.getInstructions(), new RegExp(channelId));
    assert.match(client.getInstructions(), /@host Mail Received\./);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
});

test("paired Host wake reaches the local Channel and registry is removed on close", async () => {
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-claude-channel-"));
  const notifications = [];
  const channelId = newClaudeChannelId();
  const wakeServer = await startClaudeChannelWakeServer({
    channelId,
    registryDir,
    notify: async (notification) => { notifications.push(notification); },
  });
  try {
    const registration = readClaudeChannelRegistration(channelId, { registryDir });
    assert.equal(registration.channelId, channelId);
    assert.equal(registration.port, wakeServer.port);
    const result = await sendClaudeChannelWake(channelId, { flowId: "h-parent", registryDir });
    assert.deepEqual(result, { accepted: true, channelId });
    assert.deepEqual(notifications, [{
      method: "notifications/claude/channel",
      params: { content: "@host Mail Received.", meta: { flow_id: "h-parent" } },
    }]);
  } finally {
    await wakeServer.close();
  }
  assert.equal(readClaudeChannelRegistration(channelId, { registryDir }), null);
  fs.rmSync(registryDir, { recursive: true, force: true });
});

test("stdio Channel sends its one-time pairing event after MCP initialization", async () => {
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-claude-channel-stdio-"));
  const client = new Client({ name: "claude-code-test", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(process.cwd(), "host", "claude-channel-server.mjs")],
    cwd: process.cwd(),
    env: { ...process.env, HOST_CLAUDE_CHANNEL_REGISTRY_DIR: registryDir },
    stderr: "pipe",
  });
  let pairing = null;
  let resolvePairing;
  const pairingPromise = new Promise((resolve) => { resolvePairing = resolve; });
  client.setNotificationHandler(
    z.object({
      method: z.literal("notifications/claude/channel"),
      params: z.object({ content: z.string(), meta: z.record(z.string()).optional() }),
    }),
    (notification) => {
      if (!notification.params.content.includes("Pair Claude active receiver")) return;
      pairing = notification;
      resolvePairing();
    },
  );
  try {
    await client.connect(transport);
    await Promise.race([
      pairingPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("pairing event timeout")), 3_000)),
    ]);
    const channelId = pairing.params.meta?.channel_id;
    assert.match(channelId, /^cc_/);
    assert.match(pairing.params.content, new RegExp(channelId));
    assert.equal(readClaudeChannelRegistration(channelId, { registryDir })?.pid, transport.pid);
  } finally {
    await client.close().catch(() => {});
    for (let i = 0; i < 30 && fs.readdirSync(registryDir).length; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(fs.readdirSync(registryDir), []);
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});
