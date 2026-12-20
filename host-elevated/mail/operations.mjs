// Bulk writes as resumable operations. A write first fixes the messages it
// will act on (the snapshot), then works through them in chunks until done
// or the requested budget runs out. The record, kept in the ignored
// capability cache, lets resume(op) continue the same list later and undo(op)
// reverse exactly the messages that changed.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HostError } from "#host/errors.mjs";
import { openDocument } from "#host/store.mjs";
import { mailError, writeFields } from "./normalize.mjs";

// Default slice for standalone callers without a Host execution.
export const BUDGET_MS = 16_000;
// Reloaded handles can see a live operation through its progress report.
const busy = new Set();
const KEEP_MS = 30 * 24 * 3600_000;
const OP_ID = /^op-[a-z0-9]{1,16}-[a-f0-9]{6}$/;

/** Sorted UIDs as an IMAP sequence set: [1,2,3,7] -> "1:3,7". */
export function uidSet(uids) {
  const sorted = [...new Set(uids)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}:${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(",");
}

/** "1:3,7" -> [1,2,3,7]. No "*"; at most `max` UIDs. */
export function parseUidSet(text, max) {
  if (typeof text !== "string" || !/^\d+(:\d+)?(,\d+(:\d+)?)*$/.test(text.trim()))
    throw new TypeError('A UID set must look like "1:3,7" (from a previous result).');
  const out = [];
  for (const part of text.trim().split(",")) {
    const [a, b = a] = part.split(":").map(Number);
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    if (lo < 1 || hi - lo + 1 + out.length > max) throw new RangeError(`A UID set may name 1–${max} positive UIDs.`);
    for (let uid = lo; uid <= hi; uid += 1) out.push(uid);
  }
  return [...new Set(out)].sort((x, y) => x - y);
}

function memoryStore() {
  const docs = new Map();
  return { read: (id) => structuredClone(docs.get(id) ?? null), write: (id, value) => docs.set(id, structuredClone(value)) };
}

function fileStore(dir) {
  const doc = (id) => openDocument(path.join(dir, `${id}.json`), { version: 1, mode: 0o600 });
  return {
    read: (id) => doc(id).read() ?? null,
    write: (id, value) => { fs.mkdirSync(dir, { recursive: true }); doc(id).write(value); },
    prune(now) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { return; }
      for (const name of names) {
        const file = path.join(dir, name);
        try { if (now - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file); } catch { /* ignore */ }
      }
    },
  };
}

/**
 * Operation records for one account. `run(record, {collect, step, chunkSize})`
 * first lets `collect` page in the snapshot while `record.collecting` is set,
 * then hands chunks of `record.pending` to `step`, which returns
 * `{done, missing?, failed?, map?, effective?}` for that chunk.
 */
export function createOperations({ cacheDir, account, now = Date.now, budgetMs = BUDGET_MS } = {}) {
  const store = cacheDir ? fileStore(path.join(cacheDir, "ops")) : memoryStore();
  let pruned = false;

  function save(record) {
    record.updatedAt = new Date(now()).toISOString();
    store.write(record.id, record);
  }

  function create(fields) {
    if (!pruned) { store.prune?.(now()); pruned = true; }
    const record = {
      id: `op-${now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      account, createdAt: new Date(now()).toISOString(),
      collecting: null, pending: [], done: [], missing: [], failed: [], map: {}, effective: {},
      notSelected: 0, ...fields,
    };
    save(record);
    return record;
  }

  function load(id) {
    if (typeof id !== "string" || !OP_ID.test(id)) throw new TypeError("op must be the op id from an earlier result.");
    const record = store.read(id);
    if (!record) throw mailError("MAIL_OPERATION_UNKNOWN", `No operation ${id} (operations are kept for 30 days).`);
    if (record.account !== account)
      throw mailError("MAIL_OPERATION_OTHER_ACCOUNT", `Operation ${id} belongs to account ${record.account}; load that account to continue it.`);
    if (busy.has(id)) throw mailError("MAIL_OPERATION_BUSY", "Wait for the running mail operation to finish.");
    return record;
  }

  async function run(record, { collect, step, chunkSize, budgetMs: override, execution }) {
    if (busy.has(record.id)) throw mailError("MAIL_OPERATION_BUSY", `Operation ${record.id} is already running.`);
    busy.add(record.id);
    const deadline = execution && override == null ? Infinity : now() + (override ?? budgetMs);
    const progress = () => {
      if (!execution) return;
      const done = record.done.length + record.missing.length + record.failed.length;
      execution.progress(record.collecting
        ? { phase: "select", op: record.id, done: record.collecting.scanned || record.pending.length }
        : { phase: record.action, op: record.id, done, total: done + record.pending.length, pending: record.pending.length });
    };
    let slowest = 0;
    const fits = () => {
      execution?.signal.throwIfAborted();
      return deadline === Infinity || now() + slowest * 1.2 < deadline;
    };
    const timed = async (work) => {
      if (deadline === Infinity) return work();
      const began = now();
      const value = await work();
      slowest = Math.max(slowest, now() - began);
      return value;
    };
    try {
      progress();
      while (record.collecting && fits()) {
        await timed(() => collect(record));
        save(record);
        progress();
      }
      while (!record.collecting && record.pending.length && fits()) {
        const chunk = record.pending.slice(0, chunkSize);
        const outcome = await timed(() => step(chunk, record));
        record.done.push(...(outcome.done || []));
        record.missing.push(...(outcome.missing || []));
        record.failed.push(...(outcome.failed || []));
        Object.assign(record.map, outcome.map || {});
        for (const [key, ids] of Object.entries(outcome.effective || {})) {
          if (ids.length) (record.effective[key] ??= []).push(...ids);
        }
        record.pending = record.pending.slice(chunk.length);
        save(record);
        progress();
      }
    } catch (error) {
      if (!execution) throw error;
      throw HostError.wrap(error, { details: { ...error?.details, op: record.id } });
    } finally {
      busy.delete(record.id);
    }
    if (!record.collecting && !record.pending.length && !record.done.length && record.failed.length) {
      const first = record.failed[0];
      throw mailError("MAIL_OPERATION_FAILED", `${record.action} failed for every message (first: ${first.status ?? ""} ${first.code ?? ""}).`.replace(/\s+\)/, ")"), { details: { op: record.id, failed: record.failed.slice(0, 20) } });
    }
    return record;
  }

  return Object.freeze({ create, load, save, run });
}

export const MAX_SECONDS = 300;

export function writeBudget(action, opts) {
  return secondsOf(writeFields(opts, action, ["mailbox", "seconds", "uidValidity"]));
}

export function continuationBudget(action, opts) {
  return secondsOf(writeFields(opts, action, ["seconds"]));
}

/**
 * The `seconds` option of a write, resume or undo: how long this call may
 * work before returning partial progress.
 */
export function secondsOf(opts) {
  const seconds = opts?.seconds;
  if (seconds === undefined) return null;
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > MAX_SECONDS) throw new RangeError(`seconds must be between 1 and ${MAX_SECONDS}.`);
  return seconds * 1000;
}

/** Resolve the caller on each invocation, including through a retained handle. */
export function withBudget(background, ms, work) {
  const execution = background?.execution?.current();
  if (execution) {
    execution.signal.throwIfAborted();
    return work(execution);
  }
  const pause = background?.deadline?.runPaused;
  return ms && typeof pause === "function" ? pause(work) : work();
}

/** Inverts flag/label groups ({"+\\Seen": ids}) for undo. */
export function invertEffective(effective) {
  return Object.fromEntries(Object.entries(effective).map(([key, ids]) => [`${key[0] === "+" ? "-" : "+"}${key.slice(1)}`, ids]));
}

/** The fields every write result carries. `ids` formats id lists per backend. */
export function reportOf(record, ids) {
  const complete = !record.collecting && !record.pending.length;
  return {
    action: record.action,
    op: record.id,
    mailbox: record.mailbox,
    ...(record.target ? { target: record.target } : {}),
    ...(record.add ? { add: record.add } : {}),
    ...(record.remove ? { remove: record.remove } : {}),
    complete,
    count: record.done.length,
    pending: record.collecting ? null : record.pending.length,
    ...(record.notSelected ? { notSelected: record.notSelected } : {}),
    ...(record.capped ? { capped: true } : {}),
    ...ids(record),
    ...(record.failed.length ? { failedCount: record.failed.length, failed: record.failed.slice(0, 20) } : {}),
  };
}
