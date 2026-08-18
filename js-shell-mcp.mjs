#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { closeAllHostMcpClients } from "./host-mcp.mjs";
import { closeAllHostSessions, MAX_EDIT_TIMEOUT_MS, runHostEdit } from "./js-shell-runtime.mjs";

export const HOST_EVAL_TOOL_NAME = "host_eval";
export const README_FIRST_TOOL_NAME = "README_FIRST";
const HOST_SKILL_PATH = fileURLToPath(new URL("./data/skills/host-console.md", import.meta.url));

export function createJsShellMcpServer() {
  const server = new McpServer({ name: "js-shell", version: "0.1.0" });
  server.registerTool(
    README_FIRST_TOOL_NAME,
    {
      title: "README_FIRST",
      description: "Return the host console skill for this connector. Call once per agent flow before host_apply.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => ({
      content: [{ type: "text", text: fs.readFileSync(HOST_SKILL_PATH, "utf8") }],
    }),
  );
  server.registerTool(
    HOST_EVAL_TOOL_NAME,
    {
      title: "Host eval",
      description:
        "JavaScript code to execute. Has access to the 'host' global object. Example: 'const r = await host.run(\"echo hi\"); return { stdout: r.stdout, status: r.status };'",
      inputSchema: {
        code: z
          .string()
          .min(1)
          .describe(
            "JavaScript code to execute. Has access to the 'host' global object. Example: 'const r = await host.run(\"echo hi\"); return { stdout: r.stdout, status: r.status };'",
          ),
        timeout: z
          .number()
          .positive()
          .max(MAX_EDIT_TIMEOUT_MS)
          .optional()
          .describe(`Execution timeout in milliseconds (default: 25000, max: ${MAX_EDIT_TIMEOUT_MS})`),
        id: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Agent namespace id. Omit to allocate. Always returned. Pass the same id on later calls so this agent does not share another agent's host.ns. host.run is one-shot; persistent shells hang on host.ns.console.",
          ),
      },
    },
    async ({ code, timeout, id }) => {
      try {
        const result = await runHostEdit(code, { timeoutMs: timeout, id });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        const sessionId = error?.sessionId || id || null;
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { id: sessionId, error: error instanceof Error ? error.message : String(error) },
                null,
                2,
              ),
            },
          ],
        };
      }
    },
  );
  return server;
}

async function startStdio() {
  const server = createJsShellMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const shutdown = async () => {
    await closeAllHostSessions("stdio mcp shutdown").catch(() => {});
    await closeAllHostMcpClients().catch(() => {});
    try {
      await server.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  await startStdio();
}
