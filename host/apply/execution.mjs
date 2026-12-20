// A waiter owns a reply deadline. The execution owns the work, even without a waiter.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { serialize, deserialize } from "node:v8";
import { hostCachePath } from "../cache-paths.mjs";
import { HostError } from "../errors.mjs";
import { failureOutcome } from "./response.mjs";
import { occupiedKeys, releaseNamespace } from "./namespace.mjs";
import { createApplyTrace, formatElapsed, formatTrace } from "./trace.mjs";

const flows = new Map();
const retained = new Set();
const MEMORY_BYTES = 16 * 1024 * 1024;
const MAX_RECENT = 64;
let memory = 0;
let sequence = 0;
const prefix = randomBytes(4).toString("hex");
export const observedMedia = new WeakMap();

function dispose(record) {
  if (record.bytes) memory -= record.bytes.length;
  if (record.file) {
    try { fs.unlinkSync(record.file); } catch { /* already gone */ }
  }
  record.file = record.bytes = null;
  retained.delete(record);
}

function saveOutcome(record, outcome, media) {
  const bytes = serialize({ outcome, media });
  if (bytes.length > 256 * 1024 || memory + bytes.length > MEMORY_BYTES) {
    const dir = hostCachePath("executions");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, record.id + ".bin");
    const fd = fs.openSync(file, "wx", 0o600);
    record.file = file;
    try { fs.writeFileSync(fd, bytes); }
    finally { fs.closeSync(fd); }
  } else {
    record.bytes = bytes;
    memory += bytes.length;
  }
  retained.add(record);
}

process.once("exit", () => { for (const r of retained) dispose(r); });

function prune(flow) {
  while (flow.recent.size > MAX_RECENT) {
    const oldest = flow.recent.values().next().value;
    flow.recent.delete(oldest);
    flow.records.delete(oldest.id);
    dispose(oldest);
  }
}

function cancel(r) {
  if (r.state === "running") {
    r.state = "cancelling";
    r.controller.abort(new HostError("HOST_EXECUTION_CANCELLED", "Execution " + r.id + " cancelled."));
  }
  return summary(r);
}

export function forgetExecutions(flowId) {
  const flow = flows.get(flowId);
  if (!flow) return;
  flows.delete(flowId);
  flow.closed = true;
  for (const r of flow.records.values()) dispose(r);
  flow.records.clear();
  flow.recent.clear();
  flow.background.clear();
  flow.failed.clear();
  flow.running.clear();
  flow.succeeded.clear();
}

export function stopExecutions() {
  for (const [id, flow] of flows) {
    for (const r of flow.records.values()) cancel(r);
    forgetExecutions(id);
  }
}

function elapsed(r) {
  return Math.floor((r.end ?? performance.now()) - r.start);
}

function executionSnapshot(r) {
  const s = { id: r.id, state: r.state, elapsedMs: elapsed(r) };
  if (r.end == null) {
    const active = r.trace.active();
    if (active.length) s.active = active.slice(-8);
    if (active.length > 8) s.omitted = active.length - 8;
    const keys = occupiedKeys(r);
    if (keys.length) s.occupied = keys;
  } else if (r.flow.background.has(r)) s.unclaimed = true;
  if (r.resultUnavailable) s.resultUnavailable = true;
  return s;
}

function summary(r, snapshot = executionSnapshot(r)) {
  if (!snapshot.active) return snapshot;
  const { active, ...info } = snapshot;
  return { ...info, trace: formatTrace(active) };
}

export function backgroundStatus(flowId) {
  const flow = flows.get(flowId);
  const entries = flow?.background;
  if (!entries?.size) return undefined;
  const lines = [];
  let remaining = 240;
  outer: for (const group of [flow.failed, flow.running, flow.succeeded]) {
    for (const r of group) {
      const line = r.id + " " + r.state + " " + formatElapsed(elapsed(r)) + (r.end == null ? "" : " unclaimed");
      if (line.length + 3 > remaining) break outer;
      remaining -= line.length + 3;
      lines.push(line);
    }
  }
  if (lines.length < entries.size) lines.push("+" + (entries.size - lines.length) + " more");
  return lines.join(" | ");
}

// Remove each waiter immediately on expiry. Repeated polling must not leave
// callbacks attached to an indefinitely pending promise.
function waitFor(r, ms, signal) {
  if (r.end != null || signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      r.waiters.delete(done);
      resolve();
    }
    r.waiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function executionApi(self) {
  function checkActive() {
    if (!self || self.end != null) throw new HostError("HOST_APPLY_INACTIVE", "Execution inspection needs an active apply.");
  }
  const lookup = id => {
    checkActive();
    const r = self.flow.records.get(id);
    if (!r) throw new HostError("HOST_EXECUTION_UNKNOWN", "Unknown or expired execution " + id);
    return r;
  };
  const result = id => {
    const r = lookup(id);
    const info = summary(r);
    if (r.end == null || r.state === "cancelled") return info;
    let saved;
    try { saved = deserialize(r.bytes ?? fs.readFileSync(r.file)); }
    catch {
      r.resultUnavailable = true;
      return { ...info, resultUnavailable: true, code: "HOST_RESULT_UNAVAILABLE",
        error: "Execution settled but its result is unavailable." };
    }
    r.resultUnavailable = false;
    delete info.resultUnavailable;
    const { outcome, media } = saved;
    if (media?.length && !self.collections.has(r)) self.media.push(...media);
    self.collections.add(r);
    delete info.unclaimed;
    return { ...info, ...outcome };
  };
  return {
    list({ after, limit = 32 } = {}) {
      checkActive();
      if (after != null) lookup(after);
      const size = Math.min(100, Math.max(1, Number(limit) || 32));
      const rows = [];
      let include = after == null;
      for (const r of self.flow.records.values()) {
        if (r === self || (r.inspection && !r.flow.background.has(r))) continue;
        if (include) rows.push(summary(r));
        if (rows.length >= size) break;
        if (r.id === after) include = true;
      }
      return rows;
    },
    last() {
      checkActive();
      let last = null;
      for (const r of self.flow.records.values()) {
        if (r === self) break;
        if (!r.inspection) last = r;
      }
      return last && summary(last);
    },
    get: id => summary(lookup(id)),
    trace(id, options) {
      const { events, ...page } = lookup(id).trace.snapshot(options);
      return { trace: formatTrace(events), ...page };
    },
    result,
    async wait(id, { ms = 1000 } = {}) {
      const target = lookup(id);
      const seen = new Set();
      function visit(r) {
        if (r === self) throw new HostError("HOST_EXECUTION_CYCLE", "Circular execution wait.");
        if (seen.has(r)) return;
        seen.add(r);
        for (const other of r.waiting.keys()) visit(other);
      }
      visit(target);
      self.waiting.set(target, (self.waiting.get(target) || 0) + 1);
      try {
        await waitFor(target, Math.min(Number(ms) || 0, self.deadline - performance.now() - 10), self.signal);
        self.signal.throwIfAborted();
        return result(id);
      } finally {
        const n = self.waiting.get(target) - 1;
        if (n) self.waiting.set(target, n);
        else self.waiting.delete(target);
      }
    },
    cancel(id) {
      const r = lookup(id);
      if (r === self) throw new HostError("HOST_EXECUTION_SELF", "Cannot cancel the inspecting execution.");
      return cancel(r);
    },
  };
}

export function beginExecution(flowId, timeoutMs) {
  let flow = flows.get(flowId);
  if (!flow) {
    flow = {
      records: new Map(), recent: new Set(), background: new Set(),
      failed: new Set(), running: new Set(), succeeded: new Set(),
    };
    flows.set(flowId, flow);
  }
  const controller = new AbortController();
  const start = performance.now();
  const r = {
    flow, flowId, id: "E" + prefix + "-" + (++sequence).toString(36),
    controller, signal: controller.signal, start, deadline: start + timeoutMs, state: "running",
    trace: createApplyTrace(), waiters: new Set(), waiting: new Map(), collections: new Set(), media: [],
  };
  flow.records.set(r.id, r);
  return r;
}

function finish(r, result, error, source) {
  const { flow } = r;
  r.end = performance.now();
  r.state = r.signal.aborted ? "cancelled" : error ? "failed" : "succeeded";
  r.inspection = r.trace.inspectionOnly();
  releaseNamespace(r);
  r.trace.close();
  const info = summary(r);
  if (r.state === "cancelled") delete info.unclaimed;
  if (error) {
    error.execution = info;
    error.reply = { id: r.flowId, execution: info, ...failureOutcome(error, source) };
  } else result.execution = info;
  if (flow.closed) return;
  if (flow.running.delete(r) && r.state !== "cancelled") flow[r.state].add(r);
  if (r.state === "cancelled") flow.background.delete(r);
  else {
    const { id, execution, ...outcome } = error ? error.reply : result;
    const media = error ? [] : [...(observedMedia.get(result) ?? []), ...r.media];
    if (media.length) observedMedia.set(result, media);
    try { saveOutcome(r, outcome, media); }
    catch { dispose(r); r.resultUnavailable = info.resultUnavailable = true; }
    if (!error && (!flow.background.has(r) || !info.resultUnavailable)) {
      for (const target of r.collections) {
        if (flow.background.delete(target)) {
          flow[target.state].delete(target);
          flow.recent.add(target);
        }
      }
    }
  }
  if (!flow.background.has(r)) flow.recent.add(r);
  prune(flow);
}

// Terminal logging follows execution settlement, independent of the first response.
export async function supervise(r, run, { signal, onEvent, source } = {}) {
  let reply;
  let failure;
  const publish = (event, fields) => {
    try { onEvent?.({ event, id: r.flowId, ...fields }); }
    catch (error) { console.error("Execution history unavailable", error.message); }
  };
  void (async () => {
    try { reply = await run(); }
    catch (error) { failure = error; }
    try {
      if (r.signal.aborted) {
        failure = undefined;
        reply = { id: r.flowId };
      }
      finish(r, reply, failure, source);
      publish("host_apply", { execution: executionSnapshot(r), result: failure ? null : reply, error: failure, trace: r.trace.snapshot({ limit: 24 }) });
    } catch (error) { failure = error; }
    finally {
      r.collections.clear();
      r.media.length = 0;
      for (const wake of r.waiters) wake();
    }
  })();
  await waitFor(r, r.deadline - performance.now(), signal);
  if (r.end == null) {
    r.flow.background.add(r);
    r.flow.running.add(r);
    const execution = executionSnapshot(r);
    publish("host_apply_yield", { execution });
    return { id: r.flowId, execution: summary(r, execution) };
  }
  if (failure) throw failure;
  return reply;
}
