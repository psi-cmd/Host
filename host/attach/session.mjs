import repl from "node:repl";
import { PassThrough } from "node:stream";
import util from "node:util";
import {
  createHostApi,
  disposeHostApiContext,
  installStringSeek,
  MAX_EDIT_TIMEOUT_MS,
  normalizeFlowId,
  runHostEdit,
} from "../runtime.mjs";

function replEval(server, code) {
  const source = String(code ?? "");
  const completeSource = source.endsWith("\n") ? source : `${source}\n`;
  return new Promise((resolve, reject) => {
    server.eval(completeSource, server.context, "host-attach", (error, value) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
}

function replComplete(server, line) {
  return new Promise((resolve, reject) => {
    server.complete(String(line ?? ""), (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

function inspectValue(value) {
  if (value === undefined) return null;
  return util.inspect(value, {
    colors: false,
    depth: 7,
    maxArrayLength: 200,
    maxStringLength: 100_000,
    breakLength: 120,
    compact: 3,
  });
}

function observationMetadata(observations) {
  return observations.splice(0).map((item) => ({
    observe: item.observe,
    mimeType: item.mimeType,
    bytes: item.bytes?.length ?? 0,
    ...(item.crop ? { width: item.width, height: item.height, sourceWidth: item.sourceWidth, sourceHeight: item.sourceHeight, crop: item.crop } : {}),
  }));
}

export function createHostAttachSession(flowId) {
  const id = normalizeFlowId(flowId);
  if (!id) throw new Error("Host attach requires a flow id.");

  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();

  const applyGate = {
    active: true,
    extraIds: new Set(),
    observations: [],
    // The attached REPL itself has no apply deadline. Individual Host primitives
    // still honor their own explicit/default operation timeouts.
    deadlineMs: 0x7fffffff,
  };
  const host = createHostApi(id, applyGate);
  const logs = [];
  const consoleProxy = Object.freeze({
    log: (...args) => logs.push(util.format(...args)),
    info: (...args) => logs.push(util.format(...args)),
    warn: (...args) => logs.push(util.format(...args)),
    error: (...args) => logs.push(util.format(...args)),
  });

  const server = repl.start({
    prompt: "",
    input,
    output,
    terminal: false,
    useGlobal: false,
    ignoreUndefined: true,
  });
  installStringSeek(server.context);
  server.context.host = host;
  server.context.console = consoleProxy;
  server.context.flowId = id;
  server.context.hostApply = async (source, options = {}) => {
    const timeoutMs = options?.timeoutMs;
    if (timeoutMs != null && Number(timeoutMs) > MAX_EDIT_TIMEOUT_MS) {
      throw new Error(`hostApply timeoutMs may not exceed ${MAX_EDIT_TIMEOUT_MS}.`);
    }
    return runHostEdit(source, {
      id,
      ...(timeoutMs == null ? {} : { timeoutMs: Number(timeoutMs) }),
    });
  };

  let closed = false;
  let queue = Promise.resolve();
  const serialize = (operation) => {
    const pending = queue.then(operation, operation);
    queue = pending.catch(() => {});
    return pending;
  };

  return Object.freeze({
    flowId: id,
    async eval(code) {
      if (closed) throw new Error("Host attach session is closed.");
      return serialize(async () => {
        const pendingLogs = logs.splice(0);
        try {
          const value = await replEval(server, code);
          return {
            display: inspectValue(value),
            logs: [...pendingLogs, ...logs.splice(0)],
            observations: observationMetadata(applyGate.observations),
          };
        } catch (error) {
          error.hostAttachLogs = [...pendingLogs, ...logs.splice(0)];
          observationMetadata(applyGate.observations);
          throw error;
        }
      });
    },
    async complete(line) {
      if (closed) throw new Error("Host attach session is closed.");
      return serialize(async () => {
        const [matches, completeOn] = await replComplete(server, line);
        return { matches, completeOn };
      });
    },
    async close() {
      if (closed) return { flowId: id, closed: true };
      closed = true;
      await queue.catch(() => {});
      try {
        server.close();
      } catch {
        // ignore REPL stream teardown errors
      }
      input.end();
      output.end();
      await disposeHostApiContext(id, applyGate);
      return { flowId: id, closed: true };
    },
  });
}
