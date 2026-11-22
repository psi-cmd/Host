#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { applyElevatedCatalogToSkill, listElevatedCapabilities } from "./elevated.mjs";
import { startHostAttachServer } from "./attach-server.mjs";
import { startHostLinkServer } from "./link-server.mjs";
import { closeAllHostMcpClients } from "./ns-mcp.mjs";
import { logHostApply, logHostReadme } from "./apply-log.mjs";
import { restoreChatGPTMailAtStartup } from "./chatgpt-mail-startup.mjs";
import { migrateLegacyChatGPTSelfBindings, restoreSelfBindingsAtStartup } from "./self-startup.mjs";
import { getHostMedia } from "./media-store.mjs";
import {
  allocateFlowId,
  closeAllHostSessions,
  hostEditToMcpResult,
  MAX_EDIT_TIMEOUT_MS,
  normalizeFlowId,
  runHostEdit,
  takeHostMail,
} from "./runtime.mjs";
import { getReadmeReceipt, setReadmeReceipt } from "./readme-receipts.mjs";
import { errorCodeOf, GENERIC_ERROR_CODE } from "./errors.mjs";
import { bindFlowRealm, parseHostRealm, readFlowRealm, resolveCallRealm } from "./realm.mjs";
import { formatHostDocRoute, routeHostDocs } from "./doc-routing.mjs";

export const HOST_EVAL_TOOL_NAME = "host_eval";
export const README_FIRST_TOOL_NAME = "README_FIRST";
export const HOST_MEDIA_TOOL_NAME = "media";
const HOST_SKILL_PATH = fileURLToPath(new URL("../skills/host-console.md", import.meta.url));
const README_PINNED_HEADING = "## Pinned invariants";

const BANG_ESCAPING_HINT =
  "This failure looks like JavaScript/string escaping around an embedded shell command. " +
  "Prefer a first-column raw bang cell (`! <profile> run|console ...` ... `! <EOF>`) so the shell payload is not JavaScript-escaped.";

const BANG_PATCH_ESCAPING_HINT =
  "This failure looks like JavaScript/string escaping around an embedded V4A patch. " +
  "Prefer a first-column raw bang patch cell (`! <profile> patch` ... `! <EOF>`) so the complete patch body is not JavaScript-escaped.";

const BANG_PATCH_HUNK_HINT =
  "This V4A hunk/context mismatch may be genuine context drift, but an inline patch embedded in JavaScript can also be changed by string/template escaping. " +
  "Inspect the exact patch payload; if escaping is plausible, retry with a first-column raw bang patch cell (`! <profile> patch` ... `! <EOF>`) before treating it as a real hunk mismatch.";

const BANG_WRITE_ESCAPING_HINT =
  "This failure looks like JavaScript/string escaping around a path or inline file body passed to host.write. " +
  "Prefer a first-column raw bang write cell (`! <profile> write <path>` ... `! <EOF>`) so the path and file body are not JavaScript-escaped.";

const BANG_PROTOCOL_HINT =
  "This is a raw bang protocol/framing error, not a payload execution failure. " +
  "Fix the bang header/framing named by the error and retry; preserve the payload unchanged when possible. " +
  "Raw bang cells start at column one and require an EOF with the same number of exclamation marks as the header.";

const BANG_MISSING_EOF_HINT =
  BANG_PROTOCOL_HINT +
  " For a missing EOF, reissue the same cell unchanged and append `! <EOF>` (or `!! <EOF>`, etc., matching the header depth) instead of reconstructing the payload.";

export function bangHintForFailure(source, error) {
  const edit = String(source ?? "");
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
  const bangSyntaxFailure = /^BangSyntaxError:/i.test(message) || /bang syntax at line \d+:/i.test(message);
  if (bangSyntaxFailure) {
    return /missing !+ <EOF>/i.test(message) ? BANG_MISSING_EOF_HINT : BANG_PROTOCOL_HINT;
  }
  const inlinePatch = /\bhost\.patch\s*\(/.test(edit) && /\*\*\*\s+Begin Patch|\*\*\*\s+(?:Add|Update|Delete) File:/m.test(edit);
  if (
    inlinePatch &&
    /(?:hunk|context).*(?:mismatch|did not match|failed)|(?:mismatch|did not match).*(?:hunk|context)/i.test(message)
  ) {
    return BANG_PATCH_HUNK_HINT;
  }
  if (
    !/(?:SyntaxError|Invalid or unexpected token|Unexpected (?:token|string|identifier|end of input)|missing \) after argument list|unterminated)/i.test(
      message,
    )
  ) {
    return null;
  }
  if (/\bhost\.patch\s*\(/.test(edit)) return BANG_PATCH_ESCAPING_HINT;
  if (/\bhost\.write\s*\(/.test(edit)) return BANG_WRITE_ESCAPING_HINT;
  if (
    !/\bhost\.run\s*\(|\bhost\.open\s*\(|\bhost\.ns\.[A-Za-z_$][A-Za-z0-9_$]*\.run\s*\(/.test(edit)
  ) {
    return null;
  }
  return BANG_ESCAPING_HINT;
}

function extractPinnedInvariants(manualText, { required = true } = {}) {
  const text = String(manualText ?? "");
  const start = text.indexOf(README_PINNED_HEADING);
  if (start < 0) {
    if (!required) return null;
    throw new Error(`Host skill is missing ${README_PINNED_HEADING}.`);
  }
  const next = text.indexOf("\n## ", start + README_PINNED_HEADING.length);
  return text.slice(start, next < 0 ? text.length : next).trim();
}

// Realm manuals may omit the pinned section; a repeat then returns the whole manual.
export function resolveReadmeFirst({ id, manualText, requirePinned = true } = {}) {
  const manual = String(manualText ?? "");
  if (!manual.trim()) throw new Error("Host README manual must be non-empty.");
  const requestedId = normalizeFlowId(id);
  const flowId = requestedId || allocateFlowId();
  const hash = crypto.createHash("sha256").update(manual).digest("hex");
  const full = !requestedId || getReadmeReceipt(flowId) !== hash;
  if (full) setReadmeReceipt(flowId, hash);
  const pinned = full ? null : extractPinnedInvariants(manual, { required: requirePinned });
  const body = pinned ?? manual.trim();
  const status = full ? "full" : pinned ? "unchanged; pinned invariants only" : "unchanged; full manual";
  return {
    id: flowId,
    full,
    effectiveManualSha256: hash,
    text: `Host flow id: ${flowId}\nREADME status: ${status}\n\n${body}`,
  };
}

function readmeTelemetry(flowId) {
  const manual = buildHostReadmeFirstManual(readFlowRealm(flowId));
  const effectiveManualSha256 = crypto.createHash("sha256").update(manual).digest("hex");
  const receiptManualSha256 = flowId ? getReadmeReceipt(flowId) : null;
  const readmeReceipt = !receiptManualSha256
    ? "missing"
    : receiptManualSha256 === effectiveManualSha256
      ? "current"
      : "stale";
  return { readmeReceipt, effectiveManualSha256, receiptManualSha256 };
}

export function buildHostReadmeFirstManual(realm = null) {
  const manual = fs.readFileSync(realm?.readme || HOST_SKILL_PATH, "utf8");
  return manual.includes("{{elevated_catalog")
    ? applyElevatedCatalogToSkill(manual, listElevatedCapabilities())
    : manual;
}

function realmErrorResult(id, error) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            id: id || null,
            error: error instanceof Error ? error.message : String(error),
            code: errorCodeOf(error) ?? GENERIC_ERROR_CODE,
            ...(safeDetails(error?.details) ? { details: safeDetails(error.details) } : {}),
          },
          null,
          2,
        ),
      },
    ],
  };
}

// A realm call (tools/call _meta "host/realm") gets a flow of that realm,
// allocating one when id is omitted. Other calls keep their flow's realm.
function flowForCall(id, meta) {
  const requested = parseHostRealm(meta);
  const realm = resolveCallRealm(normalizeFlowId(id), requested);
  if (!requested) return { id, realm };
  const flowId = normalizeFlowId(id) || allocateFlowId();
  bindFlowRealm(flowId, requested);
  return { id: flowId, realm };
}

export async function handleReadmeFirstTool({ id, task } = {}, { meta } = {}) {
  let flow;
  try {
    flow = flowForCall(id, meta);
  } catch (error) {
    return realmErrorResult(id, error);
  }
  const result = resolveReadmeFirst({
    id: flow.id,
    manualText: buildHostReadmeFirstManual(flow.realm),
    requirePinned: !flow.realm,
  });
  void logHostReadme({
    id: result.id,
    full: result.full,
    effectiveManualSha256: result.effectiveManualSha256,
    ...(flow.realm ? { realm: flow.realm.name } : {}),
  });
  let text = result.text;
  if (task?.trim() && !flow.realm) {
    try {
      text += formatHostDocRoute(await routeHostDocs(task));
    } catch (error) {
      text += `\n\nHost optional document routing failed (${error instanceof Error ? error.message : String(error)}). Read host.doc(topic) as needed.`;
    }
  }
  return { content: [{ type: "text", text }] };
}

export function normalizeHostMediaMode(value = "inline") {
  const mode = String(value ?? "inline").trim().toLowerCase() || "inline";
  if (mode !== "inline" && mode !== "handle") {
    throw new Error(`HOST_MEDIA_MODE must be \"inline\" or \"handle\", got ${JSON.stringify(value)}.`);
  }
  return mode;
}

export function resolveHostMediaMode({ env = process.env, argv = process.argv.slice(2) } = {}) {
  if (argv.includes("--media-handles")) return "handle";
  return normalizeHostMediaMode(env.HOST_MEDIA_MODE || "inline");
}

export async function handleHostMediaTool({ ids } = {}) {
  try {
    const media = ids.map((id) => getHostMedia(id));
    return {
      content: media.map((item) => ({
        type: item.observe,
        mimeType: item.mimeType,
        data: item.bytes.toString("base64"),
      })),
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ ids: ids ?? null, error: error instanceof Error ? error.message : String(error) }, null, 2),
        },
      ],
    };
  }
}

// Error details reach the client only when they are small, JSON-safe data.
function safeDetails(details) {
  if (!details || typeof details !== "object") return null;
  try {
    const text = JSON.stringify(details);
    return text.length <= 4000 ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export async function handleHostEvalTool({ code, timeout, id }, { mediaMode = "inline", meta } = {}) {
  const started = Date.now();
  const idAllocated = id == null || String(id).trim() === "";
  try {
    ({ id } = flowForCall(id, meta));
  } catch (error) {
    return realmErrorResult(id, error);
  }
  try {
    const result = await runHostEdit(code, { timeoutMs: timeout, id, mediaMode });
    const readme = readmeTelemetry(result.id);
    void logHostApply({
      source: code,
      idAllocated,
      timeoutMs: timeout ?? null,
      ms: Date.now() - started,
      result,
      error: null,
      ...readme,
    });
    return hostEditToMcpResult(result);
  } catch (error) {
    const sessionId = error?.sessionId || id || null;
    const mail = sessionId ? takeHostMail(sessionId) : [];
    const hint = bangHintForFailure(code, error);
    const readme = readmeTelemetry(sessionId);
    void logHostApply({
      source: code,
      idAllocated,
      timeoutMs: timeout ?? null,
      ms: Date.now() - started,
      result: null,
      error,
      mail,
      ...readme,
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
              code: errorCodeOf(error) ?? GENERIC_ERROR_CODE,
              ...(safeDetails(error?.details) ? { details: safeDetails(error.details) } : {}),
              ...(error?.hostTraceback ? { traceback: String(error.hostTraceback) } : {}),
              ...(hint ? { hint } : {}),
              ...(mail.length ? { mail } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }
}

export function createJsShellMcpServer({ mediaMode = "inline" } = {}) {
  const normalizedMediaMode = normalizeHostMediaMode(mediaMode);
  const server = new McpServer({ name: "js-shell", version: "0.1.0" });
  server.registerTool(
    README_FIRST_TOOL_NAME,
    {
      title: "README_FIRST",
      description:
        "Bootstrap/orient one Host flow. Omit id to allocate a flow id and receive the Host startup guide. Optionally pass task to have a Decision model select and inline relevant additional Host docs (API key required). Read host.doc(topic) for detailed contracts. Call once before the first normal Host use of that flow, then reuse the same id directly for later Host calls; do not call README_FIRST merely between tool-result continuations or host_apply calls. Call it again only when Host or an explicit handoff/subtask contract requires re-orientation.",
      inputSchema: {
        task: z
          .string()
          .min(1)
          .max(8000)
          .optional()
          .describe("Optional current task description used to select extra Host documentation via the configured Decision model. The base manual is always included."),
        id: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Existing Host flow id to resume README orientation. Omit to allocate a new flow id."),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args, extra) => handleReadmeFirstTool(args, { meta: extra?._meta }),
  );
  server.registerTool(
    HOST_EVAL_TOOL_NAME,
    {
      title: "Host eval",
      description:
        "JavaScript host-console edit with access to the 'host' global and bounded String.prototype.seek(patterns, { maxChars? }) context projection. Before the first normal use of a Host flow, call README_FIRST once for the startup guide; do not repeat it between host_apply calls. Use host.doc(topic) for detailed contracts. First-column bang cells support run, console, write, patch, and remote readme/host_apply; same-depth exclamation marks delimit literal payloads. Example: 'const r = await host.run({ on: \"windows-bash\" }, \"pwd\"); return r;'",
      inputSchema: {
        code: z
          .string()
          .min(1)
          .describe(
            "JavaScript host-console edit. host is in scope and every string has seek(patterns, { maxChars? }) for bounded relevant context. Before the first normal use of a Host flow, call README_FIRST once to start the flow; do not repeat it between host_apply calls. Read host.doc('bang') for full raw-cell grammar. First-column bang cells support run|console|write|patch and remote readme|host_apply; opening !, !!, !!! markers require matching same-depth EOF, and their payload stays literal. Profiles are windows-bash, windows-pwsh, or wsl-<distro>.",
          ),
        timeout: z
          .number()
          .positive()
          .max(MAX_EDIT_TIMEOUT_MS)
          .optional()
          .describe(`Execution timeout in milliseconds (default: 25000, max: ${MAX_EDIT_TIMEOUT_MS}).`),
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
    (args, extra) => handleHostEvalTool(args, { mediaMode: normalizedMediaMode, meta: extra?._meta }),
  );
  if (normalizedMediaMode === "handle") {
    server.registerTool(
      HOST_MEDIA_TOOL_NAME,
      {
        title: "Host media",
        description:
          "Resolve opaque media ids returned by host_apply in handle mode. Returns the original images/audio as MCP media content blocks in input order.",
        inputSchema: {
          ids: z
            .array(z.string().min(1).max(128))
            .min(1)
            .max(64)
            .describe("Opaque Host media ids returned by host_apply, in the order their media should be returned."),
        },
        annotations: {
          readOnlyHint: true,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      handleHostMediaTool,
    );
  }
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
  const mediaMode = resolveHostMediaMode();
  const server = createJsShellMcpServer({ mediaMode });
  const transport = new StdioServerTransport();
  let attachServer = null;
  let linkServer = null;
  let startupPhase = "host-attach-startup";
  try {
    attachServer = await startHostAttachServer();
    process.stderr.write(
      `[mcp:js-shell] host attach ready on 127.0.0.1:${attachServer.port} (pid ${attachServer.pid})\n`,
    );
    startupPhase = "host-link-startup";
    linkServer = await startHostLinkServer();
    process.stderr.write(
      `[mcp:js-shell] host link ready on 127.0.0.1:${linkServer.port} (pid ${linkServer.pid})\n`,
    );
    startupPhase = "stdio-mcp-startup";
    await server.connect(transport);
    // Register durable ChatGPT receive-flow listeners even if no agent reloads
    // its elevated capability after Host restarts. Do not block MCP startup.
    void (async () => {
      migrateLegacyChatGPTSelfBindings();
      await restoreChatGPTMailAtStartup();
      await restoreSelfBindingsAtStartup();
    })().catch((error) => logHostMcpUnhandled("mail-and-self-restore", error));
  } catch (error) {
    logHostMcpUnhandled(startupPhase, error);
    await attachServer?.close().catch(() => {});
    await linkServer?.close().catch(() => {});
    await server.close().catch(() => {});
    throw error;
  }
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await attachServer?.close().catch(() => {});
    await linkServer?.close().catch(() => {});
    await closeAllHostSessions("stdio mcp shutdown").catch(() => {});
    await closeAllHostMcpClients().catch(() => {});
    try {
      await server.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.stdin.once("end", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  await startStdio();
}
