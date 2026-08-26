#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { applyElevatedCatalogToSkill, listElevatedCapabilities } from "./elevated.mjs";
import { closeAllHostMcpClients } from "./ns-mcp.mjs";
import { logHostApply } from "./apply-log.mjs";
import { closeAllHostSessions, hostEditToMcpResult, MAX_EDIT_TIMEOUT_MS, runHostEdit, takeHostMessage } from "./runtime.mjs";

export const HOST_EVAL_TOOL_NAME = "host_eval";
export const README_FIRST_TOOL_NAME = "README_FIRST";
const HOST_SKILL_PATH = fileURLToPath(new URL("../skills/host-console.md", import.meta.url));

export async function handleHostEvalTool({ code, timeout, id }) {
  const started = Date.now();
  const idAllocated = id == null || String(id).trim() === "";
  try {
    const result = await runHostEdit(code, { timeoutMs: timeout, id });
    void logHostApply({
      source: code,
      idAllocated,
      timeoutMs: timeout ?? null,
      ms: Date.now() - started,
      result,
      error: null,
    });
    return hostEditToMcpResult(result);
  } catch (error) {
    const sessionId = error?.sessionId || id || null;
    const message = sessionId ? takeHostMessage(sessionId) : "";
    void logHostApply({
      source: code,
      idAllocated,
      timeoutMs: timeout ?? null,
      ms: Date.now() - started,
      result: null,
      error,
      message,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              id: sessionId,
              error: error instanceof Error ? error.message : String(error),
              ...(message ? { message } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }
}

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
      content: [
        {
          type: "text",
          text: applyElevatedCatalogToSkill(fs.readFileSync(HOST_SKILL_PATH, "utf8"), listElevatedCapabilities()),
        },
      ],
    }),
  );
  server.registerTool(
    HOST_EVAL_TOOL_NAME,
    {
      title: "Host eval",
      description:
        "JavaScript host-console edit with access to the 'host' global and bounded String.prototype.seek(patterns, { maxChars? }) context projection. First-column bang raw cells can embed unescaped run, console, write, and complete V4A patch payloads; call README_FIRST for the syntax. Example: 'const r = await host.run({ on: \"windows-bash\" }, \"pwd\"); return r;'",
      inputSchema: {
        code: z
          .string()
          .min(1)
          .describe(
            "JavaScript host-console edit. host is in scope and every string has seek(patterns, { maxChars? }) for bounded relevant context. First-column '! <profile> run|console|write|patch ...' raw cells end at '! <EOF>' and keep their payload outside JavaScript string escaping. Profiles are windows-bash, windows-pwsh, or wsl-<distro>. Call README_FIRST for the complete grammar.",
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
            "Agent namespace id. Omit to allocate. Always returned. Pass the same id on later calls so this agent does not share another agent's host.ns. host.run({ on }, line) is one-shot; persistent shells are host.open({ on }) hung on host.ns, or host.ns.console.run({ on }, line) then run(line).",
          ),
      },
    },
    handleHostEvalTool,
  );
  return server;
}

export function logHostMcpUnhandled(kind, reason) {
  const text = reason instanceof Error ? reason.stack || reason.message : String(reason);
  process.stderr.write(`[mcp:js-shell] ${kind}: ${text}\n`);
}

let processGuardsInstalled = false;

export function installHostMcpProcessGuards() {
  if (processGuardsInstalled) return;
  processGuardsInstalled = true;
  process.on("unhandledRejection", (reason) => {
    logHostMcpUnhandled("unhandledRejection", reason);
  });
}

async function startStdio() {
  installHostMcpProcessGuards();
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
