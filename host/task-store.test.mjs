import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  completeHostTask,
  getHostTask,
  messageHostTask,
  peekHostTasks,
  pickHostTask,
  submitHostTask,
} from "./task-store.mjs";

let dir = "";
let previousTaskStoreFile;

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test.beforeEach(() => {
  previousTaskStoreFile = process.env.HOST_TASK_STORE_FILE;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-task-store-"));
  process.env.HOST_TASK_STORE_FILE = path.join(dir, "tasks.jsonl");
});

test.afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = "";
  if (previousTaskStoreFile === undefined) delete process.env.HOST_TASK_STORE_FILE;
  else process.env.HOST_TASK_STORE_FILE = previousTaskStoreFile;
});

test("submit accepts only tag and requirement; peek is compact and filters by exact tag", async () => {
  await submitHostTask("producer-a", { tag: "zeta", requirement: "second cluster" });
  await submitHostTask("producer-a", { tag: "alpha", requirement: "x".repeat(900) });
  await assert.rejects(
    submitHostTask("producer-a", { tag: "alpha", requirement: "bad", extra: true }),
    /does not accept field/,
  );

  const board = await peekHostTasks();
  assert.deepEqual(board.queued.map((task) => task.tag), ["alpha", "zeta"]);
  assert.equal(board.queued[0].requirementChars, 900);
  assert.equal(board.queued[0].requirementTruncated, true);
  assert.ok(board.queued[0].requirementPreview.length < 900);
  assert.equal("requirement" in board.queued[0], false);
  assert.equal("messages" in board.queued[0], false);
  assert.equal(board.active.length, 0);
  assert.equal(board.timedOut.length, 0);

  const alpha = await peekHostTasks({ tag: "alpha" });
  assert.equal(alpha.tag, "alpha");
  assert.deepEqual(alpha.queued.map((task) => task.tag), ["alpha"]);
});

test("pick is atomic and binds a queued task to exactly one flow", async () => {
  const task = await submitHostTask("producer-a", { tag: "audit", requirement: "inspect the API" });
  const results = await Promise.allSettled([
    pickHostTask("worker-a", task.id),
    pickHostTask("worker-b", task.id),
  ]);
  const claimed = results.filter((item) => item.status === "fulfilled").map((item) => item.value);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].id, task.id);
  assert.ok(["worker-a", "worker-b"].includes(claimed[0].flowId));
  assert.equal(claimed[0].requirement, "inspect the API");
  assert.equal(results.filter((item) => item.status === "rejected").length, 1);

  await assert.rejects(pickHostTask("worker-c", task.id), /already picked/);
  await assert.rejects(pickHostTask("worker-c"), /task id must look like/);
});

test("peek separates timed out claims but never releases ownership", async () => {
  const task = await submitHostTask("producer-a", { tag: "long", requirement: "do some work" });
  await pickHostTask("worker-a", task.id);
  await pause(8);

  const stale = await peekHostTasks({
    staleAfterMs: 1,
    activityFor: () => ({ active: 0, lastApplyAt: 0 }),
  });
  assert.equal(stale.timedOut.length, 1);
  assert.equal(stale.timedOut[0].flowId, "worker-a");

  const active = await peekHostTasks({
    staleAfterMs: 1,
    activityFor: () => ({ active: 1, lastApplyAt: 0 }),
  });
  assert.equal(active.active.length, 1);
  assert.equal(active.timedOut.length, 0);

  await assert.rejects(pickHostTask("worker-b", task.id), /already picked/);
});

test("task channel hides peer-flow addressing and completion carries the report", async () => {
  const task = await submitHostTask("producer-a", { tag: "impl", requirement: "implement it" });
  await messageHostTask("producer-a", task.id, "One extra constraint");
  await pickHostTask("worker-a", task.id);
  await messageHostTask("worker-a", task.id, "Constraint received");
  await assert.rejects(messageHostTask("observer", task.id, "hello"), /not a participant/);
  await assert.rejects(completeHostTask("producer-a", task.id, "wrong actor"), /claimed by flow worker-a/);

  await completeHostTask("worker-a", task.id, "Implemented and tested.");
  const board = await peekHostTasks({ activityFor: () => ({ active: 0, lastApplyAt: Date.now() }) });
  assert.equal(board.completed.length, 1);
  assert.equal(board.completed[0].reportPreview, "Implemented and tested.");
  assert.equal(board.completed[0].messageCount, 2);
  assert.equal("report" in board.completed[0], false);
  assert.equal("messages" in board.completed[0], false);

  const producerView = await getHostTask(task.id);
  assert.equal(producerView.producerFlowId, "producer-a");
  assert.equal(producerView.report, "Implemented and tested.");
  assert.deepEqual(producerView.messages.map((item) => item.from), ["producer", "worker"]);
  const auditorView = await getHostTask(task.id);
  assert.equal(auditorView.producerFlowId, "producer-a");
  assert.equal(auditorView.requirement, "implement it");
  assert.equal(auditorView.status, "completed");
});

test("task operations reject flow ids that Host itself would reject", async () => {
  await assert.rejects(submitHostTask("bad id", { tag: "x", requirement: "y" }), /task producer flow id must be 1-64 letters/);
  await assert.rejects(submitHostTask("", { tag: "x", requirement: "y" }), /task producer flow id is required/);
});
