#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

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

const transport = new StdioServerTransport();
await server.connect(transport);
