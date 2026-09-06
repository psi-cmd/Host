#!/usr/bin/env node
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

if (process.env.FAKE_STDIO_START_FILE) {
  fs.appendFileSync(process.env.FAKE_STDIO_START_FILE, `${process.pid}\n`);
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
