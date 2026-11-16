import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { createHostAttachSession } from "./attach-session.mjs";
import { startHostAttachServer } from "./attach-server.mjs";
import { closeAllHostSessions, runHostEdit } from "./runtime.mjs";
import { getReadmeReceipt } from "./readme-receipts.mjs";

async function json(baseUrl, pathname, { method = "GET", body } = {}) {
  const response = await fetch(new URL(pathname, baseUrl), {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json();
  return { response, value };
}

async function runAttachCli(registryDir, args = [], input = ".exit\n") {
  const child = spawn(process.execPath, [path.join(process.cwd(), "host", "attach.mjs"), ...args], {
    env: { ...process.env, HOST_ATTACH_REGISTRY_DIR: registryDir },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(input);
  const status = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { status, stdout, stderr };
}

test("attach creates distinct flows without an id and retains their namespace after detach", async (t) => {
  t.after(() => closeAllHostSessions("attach new-flow cleanup"));
  const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-attach-new-"));
  t.after(() => fs.rm(registryDir, { recursive: true, force: true }));
  const server = await startHostAttachServer({ registryDir });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const first = await json(baseUrl, "/v1/host-attach/session", { method: "POST", body: {} });
  const second = await json(baseUrl, "/v1/host-attach/session", { method: "POST", body: {} });
  assert.equal(first.response.status, 201);
  assert.equal(first.value.createdFlow, true);
  assert.match(first.value.flowId, /^h[0-9a-f]{8}$/);
  assert.notEqual(first.value.flowId, second.value.flowId);
  assert.equal(getReadmeReceipt(first.value.flowId), null);
  const firstPath = `/v1/host-attach/session/${first.value.sessionId}`;
  await json(baseUrl, firstPath + "/eval", { method: "POST", body: { code: "host.ns.kept = 42" } });
  await json(baseUrl, firstPath, { method: "DELETE" });
  const reattached = await json(baseUrl, "/v1/host-attach/session", {
    method: "POST", body: { flowId: first.value.flowId },
  });
  assert.equal(reattached.response.status, 201);
  assert.equal(reattached.value.createdFlow, false);
  const value = await json(baseUrl, `/v1/host-attach/session/${reattached.value.sessionId}/eval`, {
    method: "POST", body: { code: "host.ns.kept" },
  });
  assert.equal(value.value.display, "42");
  const isolated = await runHostEdit("return host.ns.kept ?? null;", { id: second.value.flowId });
  assert.equal(isolated.value, null);
  for (const flowId of ["hmissing", "", null]) {
    const missing = await json(baseUrl, "/v1/host-attach/session", { method: "POST", body: { flowId } });
    assert.equal(missing.response.status, 404);
  }
});

test("host attach CLI creates a new flow with no arguments and can reconnect", async (t) => {
  t.after(() => closeAllHostSessions("attach new CLI cleanup"));
  const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-attach-new-cli-"));
  t.after(() => fs.rm(registryDir, { recursive: true, force: true }));
  const server = await startHostAttachServer({ registryDir });
  t.after(() => server.close());
  const created = await runAttachCli(registryDir, [], "host.ns.fromNewCli = 5678\n.exit\n");
  assert.equal(created.status, 0, created.stderr);
  const id = created.stderr.match(/created flow (h[0-9a-f]{8}) ->/)?.[1];
  assert.ok(id, created.stderr);
  const attached = await runAttachCli(registryDir, [id], "host.ns.fromNewCli\n.exit\n");
  assert.equal(attached.status, 0, attached.stderr);
  assert.match(attached.stdout, /5678/);
});

test("host attach CLI requires a target for multiple runtimes and accepts --pid", async (t) => {
  t.after(() => closeAllHostSessions("attach selection cleanup"));
  const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-attach-selection-"));
  t.after(() => fs.rm(registryDir, { recursive: true, force: true }));
  const server = await startHostAttachServer({ registryDir });
  t.after(() => server.close());
  let otherWrites = 0;
  const other = createServer((req, res) => {
    if (req.method !== "GET") otherWrites++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ pid: process.pid + 1, present: false, canCreateFlow: true }));
  });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => other.close(resolve)));
  await fs.writeFile(path.join(registryDir, "other.json"), JSON.stringify({ port: other.address().port }));
  const ambiguous = await runAttachCli(registryDir);
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /Multiple live Host runtimes.*--pid/);
  const selected = await runAttachCli(registryDir, ["--pid", String(process.pid)]);
  assert.equal(selected.status, 0, selected.stderr);
  assert.match(selected.stderr, new RegExp(`created flow .* -> Host pid ${process.pid}`));
  assert.equal(otherWrites, 0);
  const absent = await runAttachCli(registryDir, ["--pid", String(process.pid + 2)]);
  assert.equal(absent.status, 1);
  assert.match(absent.stderr, /No matching Host runtime/);
  const invalid = await runAttachCli(registryDir, ["--pid", "wrong"]);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /positive integer/);
});

test("attached REPL shares flow namespace and keeps lexical state with top-level await", async (t) => {
  t.after(() => closeAllHostSessions("attach session test cleanup"));
  const first = await runHostEdit("host.ns.answer = 41; return host.id;");
  const session = createHostAttachSession(first.id);
  t.after(() => session.close());

  assert.equal((await session.eval("host.ns.answer + 1")).display, "42");
  assert.equal((await session.eval("let localValue = 8")).display, null);
  assert.equal((await session.eval("localValue + 2")).display, "10");
  assert.equal((await session.eval("await Promise.resolve(host.id)")).display, `'${first.id}'`);
  assert.equal((await session.eval("'abc'.seek('b')")).display, "'abc'");

  await session.eval("host.ns.fromAttach = 99");
  const fromApply = await runHostEdit("return host.ns.fromAttach;", { id: first.id });
  assert.equal(fromApply.value, 99);

  const completion = await session.complete("host.pro");
  assert.ok(completion.matches.includes("host.profiles"), JSON.stringify(completion));
});

test("attach HTTP server discovers a live flow and evaluates in that same runtime", async (t) => {
  t.after(() => closeAllHostSessions("attach server test cleanup"));
  const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-attach-test-"));
  t.after(() => fs.rm(registryDir, { recursive: true, force: true }));

  const first = await runHostEdit("host.ns.shared = 'same-runtime'; return host.id;");
  const attachServer = await startHostAttachServer({ registryDir });
  t.after(() => attachServer.close());
  const baseUrl = `http://127.0.0.1:${attachServer.port}`;

  const probe = await json(baseUrl, `/v1/host-attach/probe?flowId=${encodeURIComponent(first.id)}`);
  assert.equal(probe.response.status, 200);
  assert.equal(probe.value.present, true);
  assert.equal(probe.value.pid, process.pid);

  const created = await json(baseUrl, "/v1/host-attach/session", {
    method: "POST",
    body: { flowId: first.id },
  });
  assert.equal(created.response.status, 201);

  const sessionPath = `/v1/host-attach/session/${created.value.sessionId}`;
  const evaluated = await json(baseUrl, `${sessionPath}/eval`, {
    method: "POST",
    body: { code: "({ id: host.id, shared: host.ns.shared })" },
  });
  assert.equal(evaluated.response.status, 200);
  assert.match(evaluated.value.display, new RegExp(first.id));
  assert.match(evaluated.value.display, /same-runtime/);

  const completed = await json(baseUrl, `${sessionPath}/complete`, {
    method: "POST",
    body: { line: "host.ele" },
  });
  assert.equal(completed.response.status, 200);
  assert.ok(completed.value.matches.includes("host.elevated"), JSON.stringify(completed.value));

  const closed = await json(baseUrl, sessionPath, { method: "DELETE" });
  assert.equal(closed.response.status, 200);
  assert.equal(closed.value.closed, true);

  const registry = JSON.parse(await fs.readFile(attachServer.registryFile, "utf8"));
  assert.equal(registry.pid, process.pid);
  assert.equal(registry.port, attachServer.port);
});

test("host attach CLI discovers the owning runtime and runs an interactive command", async (t) => {
  t.after(() => closeAllHostSessions("attach cli test cleanup"));
  const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), "host-attach-cli-test-"));
  t.after(() => fs.rm(registryDir, { recursive: true, force: true }));

  const first = await runHostEdit("host.ns.cliValue = 1234; return host.id;");
  const attachServer = await startHostAttachServer({ registryDir });
  t.after(() => attachServer.close());

  const child = spawn(process.execPath, [path.join(process.cwd(), "host", "attach.mjs"), first.id], {
    cwd: process.cwd(),
    env: { ...process.env, HOST_ATTACH_REGISTRY_DIR: registryDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.end("host.ns.cliValue\n.exit\n");
  const status = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  assert.equal(status, 0, stderr);
  assert.match(stderr, new RegExp(`flow ${first.id} -> Host pid ${process.pid}`));
  assert.match(stdout, /1234/);
});
