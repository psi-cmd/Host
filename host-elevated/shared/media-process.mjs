import { fork } from "node:child_process";
import { HostError } from "#host/errors.mjs";
import { processServices } from "#host/services.mjs";

const WORKER = new URL("./media-worker.mjs", import.meta.url);
const DEFAULT_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 30_000;
const WORKER_ENV = /^(PATH|SYSTEMROOT|SYSTEMDRIVE|TEMP|TMP|TMPDIR|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|NODE_USE_SYSTEM_CA|SSL_CERT_(FILE|DIR)|(HTTP|HTTPS|NO)_PROXY)$/i;

function workerFailure(cause, details) {
  return new HostError("HOST_MEDIA_WORKER_FAILED", "Media process stopped before returning a result.", { cause, details });
}

function mediaTimeout(job, timeoutMs) {
  const queued = !job.slot;
  const message = queued ? " timed out while waiting for a process." : " timed out.";
  return new HostError("HOST_MEDIA_TIMEOUT", "Media " + job.operation + message, {
    details: { operation: job.operation, timeoutMs, queued },
  });
}

function reviveError(data) {
  const cause = data.cause ? reviveError(data.cause) : undefined;
  const error = data.errors
    ? new AggregateError(data.errors.map(reviveError), data.message, { cause })
    : new Error(data.message, { cause });
  error.name = data.name;
  if (data.code !== undefined) error.code = data.code;
  if (data.stack) error.stack = data.stack;
  return error;
}

export function createMediaProcessPool({ entry = WORKER, size = 2, idleMs = IDLE_TIMEOUT_MS } = {}) {
  const slots = new Set();
  const queue = new Set();
  let nextId = 0;
  let closed = false;

  function finish(job, error, value) {
    clearTimeout(job.timer);
    if (job.slot) job.slot.job = null;
    else queue.delete(job);
    if (error) job.reject(error);
    else job.resolve(value);
  }

  function retire(slot, error) {
    if (slot.retiring) return;
    slot.retiring = true;
    clearTimeout(slot.idle);
    if (slot.job) finish(slot.job, error);
    if (slot.child.pid && slot.child.exitCode === null && slot.child.signalCode === null) {
      slot.child.ref();
      slot.child.kill("SIGKILL");
    }
  }

  function arm(job, interval = job.timeoutMs) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      const error = mediaTimeout(job, interval);
      if (job.slot) retire(job.slot, error);
      else finish(job, error);
    }, Math.max(0, Math.min(interval, job.deadline - performance.now())));
  }

  function start() {
    const child = fork(entry, [], {
      execArgv: [],
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => WORKER_ENV.test(name))),
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const done = Promise.withResolvers();
    const slot = { child, done: done.promise, job: null, idle: null, retiring: false };
    slots.add(slot);
    child.on("error", cause => retire(slot, workerFailure(cause)));
    child.once("disconnect", () => retire(slot, workerFailure()));
    child.once("close", (exitCode, signal) => {
      clearTimeout(slot.idle);
      if (slot.job) finish(slot.job, workerFailure(undefined, { exitCode, signal }));
      slots.delete(slot);
      done.resolve();
      drain();
    });
    child.on("message", (reply) => {
      const job = slot.job;
      if (!job || reply?.id !== job.id) return;
      if (reply.type === "progress") {
        if (job.stepTimeoutMs) arm(job, job.stepTimeoutMs);
        return;
      }
      if (reply.ok === true) finish(job, null, reply.value);
      else if (reply.ok === false && typeof reply.error?.message === "string") finish(job, reviveError(reply.error));
      else { retire(slot, workerFailure()); return; }
      drain();
      if (!slot.job) {
        slot.idle = setTimeout(() => retire(slot), idleMs);
        slot.idle.unref();
        child.channel?.unref();
        child.unref();
      }
    });
    return slot;
  }

  function drain() {
    while (!closed && queue.size) {
      let slot = [...slots].find(item => !item.job && !item.retiring);
      if (!slot && slots.size >= size) return;
      const job = queue.values().next().value;
      queue.delete(job);
      if (job.deadline <= performance.now()) {
        finish(job, mediaTimeout(job, job.timeoutMs));
        continue;
      }
      try { slot ??= start(); } catch (cause) { finish(job, workerFailure(cause)); continue; }
      clearTimeout(slot.idle);
      slot.child.ref();
      slot.child.channel?.ref();
      job.slot = slot;
      slot.job = job;
      arm(job, job.stepTimeoutMs);
      const { args } = job;
      job.args = null;
      try {
        slot.child.send({ id: job.id, operation: job.operation, args }, (cause) => {
          if (cause && slot.job === job) retire(slot, workerFailure(cause));
        });
      } catch (cause) {
        retire(slot, workerFailure(cause));
      }
    }
  }

  function close() {
    closed = true;
    const error = workerFailure();
    for (const job of queue) finish(job, error);
    for (const slot of slots) retire(slot, error);
    return Promise.all([...slots].map(slot => slot.done));
  }

  return {
    run(operation, args, { timeoutMs = DEFAULT_TIMEOUT_MS, stepTimeoutMs } = {}) {
      if (closed) return Promise.reject(workerFailure());
      return new Promise((resolve, reject) => {
        const job = { id: ++nextId, operation, args, timeoutMs, stepTimeoutMs, deadline: performance.now() + timeoutMs, resolve, reject };
        queue.add(job);
        arm(job);
        drain();
      });
    },
    close,
  };
}

export function runMediaOperation(operation, args, options) {
  const pool = processServices.get("elevated.media.process-pool", () => {
    const service = createMediaProcessPool();
    process.once("exit", () => service.close());
    return service;
  });
  return pool.run(operation, args, options);
}

export function mediaJpegDataUrl(bytes) {
  return "data:image/jpeg;base64," + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}
