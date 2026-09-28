import crypto from "node:crypto";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { hostCachePath } from "./cache-paths.mjs";
import { FLOW_ID_RULE, isValidFlowId } from "./flow-id.mjs";

export const DEFAULT_HOST_TASK_STORE_FILE = hostCachePath("host-task", "tasks.jsonl");
export const DEFAULT_HOST_TASK_STALE_MS = 30 * 60 * 1000;
export const MAX_HOST_TASK_TEXT_CHARS = 100_000;
export const HOST_TASK_REQUIREMENT_PREVIEW_CHARS = 600;

const stores = new Map();

function taskStoreFile() {
  const raw = process.env.HOST_TASK_STORE_FILE;
  if (raw != null && String(raw).trim() !== "") return path.resolve(String(raw).trim());
  return DEFAULT_HOST_TASK_STORE_FILE;
}

function taskStaleMs() {
  const n = Number(process.env.HOST_TASK_STALE_MS ?? DEFAULT_HOST_TASK_STALE_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_HOST_TASK_STALE_MS;
}

function normalizeFlowId(value, label = "flow id") {
  const text = String(value ?? "").trim();
  if (!text) throw new TypeError(`${label} is required.`);
  if (!isValidFlowId(text)) throw new TypeError(`${label} must be ${FLOW_ID_RULE}; got ${JSON.stringify(text)}.`);
  return text;
}

function normalizeText(value, label, { maxChars = MAX_HOST_TASK_TEXT_CHARS } = {}) {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string.`);
  const text = value.trim();
  if (!text) throw new TypeError(`${label} must not be empty.`);
  if (text.length > maxChars) throw new TypeError(`${label} must be at most ${maxChars} characters.`);
  return text;
}

function normalizeSubmitInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("host.task.submit expects { tag, requirement }.");
  }
  const unknown = Object.keys(input).filter((key) => !["tag", "requirement"].includes(key));
  if (unknown.length) throw new TypeError(`host.task.submit does not accept field(s): ${unknown.join(", ")}`);
  return {
    tag: normalizeText(input.tag, "host.task.submit tag", { maxChars: 200 }),
    requirement: normalizeText(input.requirement, "host.task.submit requirement"),
  };
}

function normalizeTaskId(value) {
  const id = String(value ?? "").trim();
  if (!/^t[a-f0-9]{12}$/.test(id)) throw new TypeError("task id must look like t followed by 12 lowercase hex digits.");
  return id;
}

function storeForCurrentFile() {
  const file = taskStoreFile();
  let store = stores.get(file);
  if (!store) {
    store = { file, loaded: false, tasks: new Map(), chain: Promise.resolve() };
    stores.set(file, store);
  }
  return store;
}

function applyEvent(store, event) {
  if (!event || typeof event !== "object") return;
  if (event.event === "submitted" && event.task?.id) {
    store.tasks.set(event.task.id, {
      ...event.task,
      messages: Array.isArray(event.task.messages) ? [...event.task.messages] : [],
    });
    return;
  }
  const task = store.tasks.get(event.id);
  if (!task) return;
  if (event.event === "picked") {
    task.status = "picked";
    task.pickedAt = event.pickedAt;
    task.pickedBy = event.flowId;
  } else if (event.event === "completed") {
    task.status = "completed";
    task.completedAt = event.completedAt;
    task.report = event.report;
  } else if (event.event === "message" && event.message) {
    task.messages.push(event.message);
  }
}

async function loadStore(store) {
  if (store.loaded) return;
  let text = "";
  try {
    text = await fsp.readFile(store.file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      applyEvent(store, JSON.parse(line));
    } catch {
      // Ignore malformed historical rows rather than making the task board unavailable.
    }
  }
  store.loaded = true;
}

async function appendEvent(store, event) {
  await fsp.mkdir(path.dirname(store.file), { recursive: true });
  await fsp.appendFile(store.file, `${JSON.stringify(event)}\n`, "utf8");
  applyEvent(store, event);
}

function serialize(store, operation) {
  const run = store.chain.then(async () => {
    await loadStore(store);
    return operation(store);
  });
  store.chain = run.then(() => undefined, () => undefined);
  return run;
}

function createTaskId(store) {
  for (let i = 0; i < 100; i += 1) {
    const id = `t${crypto.randomBytes(6).toString("hex")}`;
    if (!store.tasks.has(id)) return id;
  }
  throw new Error("could not allocate a unique task id");
}

function publicMessages(task) {
  return task.messages.map((message) => ({
    at: message.at,
    from: message.flowId === task.submittedBy ? "producer" : "worker",
    text: message.text,
  }));
}

function fullPublicTask(task) {
  return {
    id: task.id,
    tag: task.tag,
    requirement: task.requirement,
    submittedAt: task.submittedAt,
    messages: publicMessages(task),
  };
}

function previewText(text, maxChars = HOST_TASK_REQUIREMENT_PREVIEW_CHARS) {
  const value = String(text ?? "");
  if (value.length <= maxChars) {
    return { text: value, chars: value.length, truncated: false };
  }
  const contentChars = Math.max(2, maxChars - 1);
  const headChars = Math.ceil(contentChars * 0.75);
  const tailChars = contentChars - headChars;
  return {
    text: `${value.slice(0, headChars)}…${tailChars ? value.slice(-tailChars) : ""}`,
    chars: value.length,
    truncated: true,
  };
}

function boardPublicTask(task) {
  const requirement = previewText(task.requirement);
  return {
    id: task.id,
    tag: task.tag,
    requirementPreview: requirement.text,
    requirementChars: requirement.chars,
    requirementTruncated: requirement.truncated,
    submittedAt: task.submittedAt,
    messageCount: task.messages.length,
  };
}

function pickedPublicTask(task, activity, now, staleAfterMs) {
  const activeApplyCount = Math.max(0, Number(activity?.active) || 0);
  const lastApplyMs = Math.max(0, Number(activity?.lastApplyAt) || 0);
  const pickedMs = Date.parse(task.pickedAt) || 0;
  const activityMs = Math.max(pickedMs, lastApplyMs);
  const idleMs = Math.max(0, now - activityMs);
  return {
    ...boardPublicTask(task),
    pickedAt: task.pickedAt,
    flowId: task.pickedBy,
    activeApplyCount,
    lastApplyAt: lastApplyMs ? new Date(lastApplyMs).toISOString() : null,
    idleMs,
    timedOut: activeApplyCount === 0 && idleMs >= staleAfterMs,
  };
}

function sortTasks(items) {
  return items.sort((a, b) => a.tag.localeCompare(b.tag) || a.submittedAt.localeCompare(b.submittedAt));
}

export async function submitHostTask(flowId, input) {
  const producer = normalizeFlowId(flowId, "task producer flow id");
  const normalized = normalizeSubmitInput(input);
  const store = storeForCurrentFile();
  return serialize(store, async () => {
    const submittedAt = new Date().toISOString();
    const task = {
      id: createTaskId(store),
      ...normalized,
      status: "queued",
      submittedAt,
      submittedBy: producer,
      pickedAt: null,
      pickedBy: null,
      completedAt: null,
      report: null,
      messages: [],
    };
    await appendEvent(store, { at: submittedAt, event: "submitted", task });
    return fullPublicTask(task);
  });
}

export async function pickHostTask(flowId, taskId) {
  const worker = normalizeFlowId(flowId, "task worker flow id");
  const requestedId = normalizeTaskId(taskId);
  const store = storeForCurrentFile();
  return serialize(store, async () => {
    const task = store.tasks.get(requestedId);
    if (!task) throw new Error(`task ${requestedId} does not exist`);
    if (task.status !== "queued") throw new Error(`task ${task.id} is already ${task.status}`);
    const pickedAt = new Date().toISOString();
    await appendEvent(store, { at: pickedAt, event: "picked", id: task.id, flowId: worker, pickedAt });
    return {
      ...fullPublicTask(task),
      pickedAt: task.pickedAt,
      flowId: task.pickedBy,
    };
  });
}

export async function completeHostTask(flowId, taskId, report) {
  const worker = normalizeFlowId(flowId, "task worker flow id");
  const id = normalizeTaskId(taskId);
  const text = normalizeText(report, "host.task.complete report");
  const store = storeForCurrentFile();
  return serialize(store, async () => {
    const task = store.tasks.get(id);
    if (!task) throw new Error(`task ${id} does not exist`);
    if (task.status !== "picked") throw new Error(`task ${id} is ${task.status}, not picked`);
    if (task.pickedBy !== worker) throw new Error(`task ${id} is claimed by flow ${task.pickedBy}`);
    const completedAt = new Date().toISOString();
    await appendEvent(store, { at: completedAt, event: "completed", id, flowId: worker, completedAt, report: text });
    return {
      ...fullPublicTask(task),
      pickedAt: task.pickedAt,
      flowId: task.pickedBy,
      completedAt: task.completedAt,
      report: task.report,
    };
  });
}

export async function messageHostTask(flowId, taskId, text) {
  const sender = normalizeFlowId(flowId, "task message flow id");
  const id = normalizeTaskId(taskId);
  const messageText = normalizeText(text, "host.task.message text");
  const store = storeForCurrentFile();
  return serialize(store, async () => {
    const task = store.tasks.get(id);
    if (!task) throw new Error(`task ${id} does not exist`);
    if (sender !== task.submittedBy && sender !== task.pickedBy) {
      throw new Error(`flow ${sender} is not a participant in task ${id}`);
    }
    const at = new Date().toISOString();
    const message = { at, flowId: sender, text: messageText };
    await appendEvent(store, { at, event: "message", id, flowId: sender, message });
    return { id, at, from: sender === task.submittedBy ? "producer" : "worker", text: messageText };
  });
}

export async function getHostTask(taskId) {
  const id = normalizeTaskId(taskId);
  const store = storeForCurrentFile();
  return serialize(store, async () => {
    const task = store.tasks.get(id);
    if (!task) throw new Error(`task ${id} does not exist`);
    return {
      ...fullPublicTask(task),
      producerFlowId: task.submittedBy,
      status: task.status,
      pickedAt: task.pickedAt,
      flowId: task.pickedBy,
      completedAt: task.completedAt,
      report: task.report,
    };
  });
}

export async function peekHostTasks({ activityFor = () => ({}), staleAfterMs = taskStaleMs(), tag = null } = {}) {
  const threshold = Number(staleAfterMs);
  if (!Number.isFinite(threshold) || threshold <= 0) throw new TypeError("task staleAfterMs must be a positive number.");
  const tagFilter = tag == null ? null : normalizeText(tag, "host.task.peek tag", { maxChars: 200 });
  const store = storeForCurrentFile();
  return serialize(store, async () => {
    const now = Date.now();
    const queued = [];
    const active = [];
    const timedOut = [];
    const completed = [];
    for (const task of store.tasks.values()) {
      if (tagFilter != null && task.tag !== tagFilter) continue;
      if (task.status === "queued") {
        queued.push(boardPublicTask(task));
        continue;
      }
      const activity = task.pickedBy ? await activityFor(task.pickedBy) : {};
      const picked = pickedPublicTask(task, activity, now, threshold);
      if (task.status === "completed") {
        const report = previewText(task.report);
        completed.push({
          ...picked,
          timedOut: false,
          completedAt: task.completedAt,
          reportPreview: report.text,
          reportChars: report.chars,
          reportTruncated: report.truncated,
        });
      } else if (picked.timedOut) {
        timedOut.push(picked);
      } else {
        active.push(picked);
      }
    }
    return {
      staleAfterMs: threshold,
      tag: tagFilter,
      queued: sortTasks(queued),
      active: sortTasks(active),
      timedOut: sortTasks(timedOut),
      completed: sortTasks(completed),
    };
  });
}
