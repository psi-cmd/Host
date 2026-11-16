#!/usr/bin/env node
import fsp from "node:fs/promises";
import path from "node:path";
import repl from "node:repl";
import util from "node:util";
import { fileURLToPath } from "node:url";

const REGISTRY_DIR =
  process.env.HOST_ATTACH_REGISTRY_DIR ||
  fileURLToPath(new URL("../.cache/host-attach/", import.meta.url));
const REMOTE_VALUE = Symbol("host-attach.remote-value");

function usage() {
  return "Usage: npm run host:attach -- [flow-id] [--pid <host-pid>]\n   or: node host/attach.mjs [flow-id] [--pid <host-pid>]\nOmit flow-id to create a new flow. Use --pid when multiple Host runtimes are live.";
}

async function requestJson(baseUrl, pathname, { method = "GET", body, timeoutMs } = {}) {
  const controller = timeoutMs ? new AbortController() : null;
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch(new URL(pathname, baseUrl), {
      method,
      signal: controller?.signal,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error || `Host attach request failed with HTTP ${response.status}.`);
      error.name = payload.name || "HostAttachError";
      error.logs = payload.logs || [];
      throw error;
    }
    return payload;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function registryEntries() {
  const names = await fsp.readdir(REGISTRY_DIR).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  const entries = [];
  for (const name of names.filter((item) => item.endsWith(".json"))) {
    const file = path.join(REGISTRY_DIR, name);
    try {
      const value = JSON.parse(await fsp.readFile(file, "utf8"));
      if (!Number.isInteger(value.port) || value.port <= 0) throw new Error("bad port");
      entries.push({ ...value, file });
    } catch {
      await fsp.unlink(file).catch(() => {});
    }
  }
  return entries;
}

async function discoverFlow(flowId = "", pid) {
  const entries = await registryEntries();
  const probes = await Promise.all(entries.map(async (entry) => {
    const baseUrl = `http://${entry.host || "127.0.0.1"}:${entry.port}`;
    try {
      const probe = await requestJson(
        baseUrl,
        `/v1/host-attach/probe?flowId=${encodeURIComponent(flowId)}`,
        { timeoutMs: 800 },
      );
      return { entry, baseUrl, probe };
    } catch {
      await fsp.unlink(entry.file).catch(() => {});
      return null;
    }
  }));
  const live = probes.filter(Boolean);

  const matches = live.filter((item) =>
    (!flowId || item.probe.present) && (pid === undefined || item.probe.pid === pid));
  if (matches.length === 1) {
    if (!flowId && !matches[0].probe.canCreateFlow) {
      throw new Error("This Host runtime does not support creating a flow through attach. Restart/reload it first.");
    }
    return matches[0];
  }
  if (matches.length > 1) {
    throw new Error(
      `${flowId ? "Flow " + flowId + " is present in multiple" : "Multiple live"} Host runtimes: ${matches.map((item) => item.probe.pid).join(", ")}. Select one with --pid <host-pid>.`,
    );
  }
  if (live.length === 0) {
    throw new Error("No live Host attach server was found. Restart/reload the Host MCP process after installing this feature.");
  }
  if (pid !== undefined) {
    throw new Error(`No matching Host runtime for --pid ${pid}${flowId ? " and flow " + flowId : ""} (live pids: ${live.map((item) => item.probe.pid).join(", ")}).`);
  }
  throw new Error(
    `Flow ${flowId} is not live in any discovered Host runtime (live pids: ${live.map((item) => item.probe.pid).join(", ")}).`,
  );
}

function remoteWriter(value) {
  if (value && value[REMOTE_VALUE]) return value.display;
  return util.inspect(value, { colors: process.stdout.isTTY });
}

function printSideEffects(result) {
  for (const line of result.logs || []) process.stdout.write(`${line}\n`);
  for (const item of result.observations || []) {
    process.stdout.write(`[observe ${item.observe} ${item.mimeType} ${item.bytes} bytes]\n`);
  }
}

async function main() {
  const { values, positionals } = util.parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    allowPositionals: true,
    options: { pid: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    process.stderr.write(`${usage()}\n`);
    return;
  }
  if (positionals.length > 1) throw new Error(usage());
  const [flowId] = positionals;
  const pid = values.pid === undefined ? undefined : Number(values.pid);
  if (pid !== undefined && (!/^\d+$/.test(values.pid) || !Number.isSafeInteger(pid) || pid <= 0)) {
    throw new Error("--pid must be a positive integer.");
  }

  const target = await discoverFlow(flowId, pid);
  const created = await requestJson(target.baseUrl, "/v1/host-attach/session", {
    method: "POST",
    body: { flowId },
  });
  const sessionPath = `/v1/host-attach/session/${encodeURIComponent(created.sessionId)}`;

  process.stderr.write(
    `[host-attach] ${created.createdFlow ? "created flow" : "flow"} ${created.flowId} -> Host pid ${created.pid}. Globals: host, flowId, hostApply(). Top-level await is enabled.\n`,
  );

  let remoteQueue = Promise.resolve();
  const shell = repl.start({
    prompt: `host(${created.flowId})> `,
    ignoreUndefined: true,
    writer: remoteWriter,
    eval(command, _context, _filename, callback) {
      const operation = remoteQueue.then(() => requestJson(target.baseUrl, `${sessionPath}/eval`, {
        method: "POST",
        body: { code: command },
      }));
      remoteQueue = operation.catch(() => {});
      operation.then(
        (result) => {
          printSideEffects(result);
          if (result.display == null) callback(null, undefined);
          else callback(null, { [REMOTE_VALUE]: true, display: result.display });
        },
        (error) => {
          for (const line of error.logs || []) process.stdout.write(`${line}\n`);
          callback(error);
        },
      );
    },
    completer(line, callback) {
      requestJson(target.baseUrl, `${sessionPath}/complete`, {
        method: "POST",
        body: { line },
      }).then(
        (result) => callback(null, [result.matches || [], result.completeOn ?? line]),
        (error) => callback(error),
      );
    },
  });

  let closing = false;
  const closeRemote = async () => {
    if (closing) return;
    closing = true;
    await remoteQueue.catch(() => {});
    await requestJson(target.baseUrl, sessionPath, { method: "DELETE" }).catch(() => {});
  };
  shell.on("exit", () => {
    void closeRemote();
  });
  process.once("SIGTERM", () => {
    void closeRemote().finally(() => process.exit(0));
  });
}

main().catch((error) => {
  process.stderr.write(`[host-attach] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
