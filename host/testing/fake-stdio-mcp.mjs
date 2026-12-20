#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
// A stdio upstream on the v1 SDK (a devDependency): the gateway has to keep
// serving upstreams that have not moved to v2.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

if (process.env.FAKE_STDIO_START_FILE) {
  fs.appendFileSync(process.env.FAKE_STDIO_START_FILE, `${process.pid}\n`);
}

if (process.env.FAKE_STDIO_BIND_PORT) {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(Number(process.env.FAKE_STDIO_BIND_PORT), "127.0.0.1", resolve);
  });
}

const server = new McpServer({ name: "fake-stdio-upstream", version: "0.0.1" });
server.registerTool(
  "echo_stdio",
  {
    description: "Echo a string over stdio MCP",
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({
    content: [{ type: "text", text: `stdio:${text}` }],
  }),
);
if (process.env.FAKE_STDIO_SHARED_STATE === "true") {
  let remembered = "";
  let mutations = 0;
  server.registerTool(
    "slow_remember_stdio",
    { description: "Mutate once before delayed reply", inputSchema: { text: z.string(), delay: z.number() } },
    async ({ text, delay }) => {
      remembered = text;
      mutations += 1;
      await new Promise(resolve => setTimeout(resolve, delay));
      return { content: [{ type: "text", text: JSON.stringify({ remembered, mutations, pid: process.pid }) }] };
    },
  );
  server.registerTool(
    "state_stdio",
    { description: "Inspect process state without mutation", inputSchema: {} },
    async () => ({ content: [{ type: "text", text: JSON.stringify({ remembered, mutations, pid: process.pid }) }] }),
  );
  server.registerTool(
    "remember_stdio",
    { description: "Remember a string in this process", inputSchema: { text: z.string() } },
    async ({ text }) => {
      remembered = text;
      return { content: [{ type: "text", text: `stored:${process.pid}` }] };
    },
  );
  server.registerTool(
    "recall_stdio",
    { description: "Recall the string from this process", inputSchema: {} },
    async () => ({ content: [{ type: "text", text: `${remembered}:${process.pid}` }] }),
  );
  server.registerTool(
    "meta_stdio",
    { description: "Echo the request _meta seen by this process", inputSchema: {} },
    async (_args, extra) => ({ content: [{ type: "text", text: JSON.stringify(extra?._meta ?? null) }] }),
  );
}
if (process.env.FAKE_STDIO_ENABLE_CRASH === "true") {
  server.registerTool(
    "crash_stdio",
    {
      description: "Exit the fake upstream before replying",
      inputSchema: {},
    },
    async () => {
      setImmediate(() => process.exit(86));
      return new Promise(() => {});
    },
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
