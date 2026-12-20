import "../testing/host-link-test-env.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startHostLinkServer } from "./server.mjs";
import { createHostApi, listConnectedProfiles } from "../runtime.mjs";

// Bootstrap URLs must come from the test's own listener, not the operator's
// deployment origin that secrets.env may set.
delete process.env.MCP_PUBLIC_ORIGIN;

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("timed out waiting for condition");
}

function get({ port, requestPath }) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: requestPath }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    }).once("error", reject);
  });
}

test("HostLink serves newly added and replaced native helper files without restart", async (t) => {
  const nativeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-live-native-"));
  t.after(() => fsp.rm(nativeDir, { recursive: true, force: true }));
  const server = await startHostLinkServer({ port: 0, nativeDir });
  t.after(() => server.close());

  const missing = await get({ port: server.port, requestPath: "/host-link/bin/new-target" });
  assert.equal(missing.status, 404);

  const added = Buffer.from("added-after-start\n");
  await fsp.writeFile(path.join(nativeDir, "new-target.v5"), added);
  const first = await get({ port: server.port, requestPath: "/host-link/bin/new-target" });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, added);

  const windowsV1 = Buffer.from("windows-helper-v1\n");
  await fsp.writeFile(path.join(nativeDir, "windows-x86_64.v5.exe"), windowsV1);
  const cmdV1 = await get({ port: server.port, requestPath: "/host-link/connect.cmd" });
  const cmdTextV1 = cmdV1.body.toString("utf8");
  assert.equal(cmdV1.status, 200);
  assert.doesNotMatch(cmdTextV1, /powershell/i);
  assert.match(cmdTextV1, /windows-x86_64/);
  assert.match(cmdTextV1, new RegExp(crypto.createHash("sha256").update(windowsV1).digest("hex")));

  const windowsV2 = Buffer.from("windows-helper-v2\n");
  await fsp.writeFile(path.join(nativeDir, "windows-x86_64.v5.exe"), windowsV2);
  const cmdV2 = await get({ port: server.port, requestPath: "/host-link/connect.cmd" });
  assert.match(
    cmdV2.body.toString("utf8"),
    new RegExp(crypto.createHash("sha256").update(windowsV2).digest("hex")),
  );
  const binaryV2 = await get({ port: server.port, requestPath: "/host-link/bin/windows-x86_64" });
  assert.deepEqual(binaryV2.body, windowsV2);
});

test("Windows native HostLink helper exposes a cmd shell without PowerShell", {
  skip: process.platform !== "win32",
}, async (t) => {
  const helper = fileURLToPath(new URL("./native-bin/windows-x86_64.v5.exe", import.meta.url));
  try {
    await fsp.access(helper);
  } catch {
    t.skip("Windows native HostLink helper is not built");
    return;
  }

  const server = await startHostLinkServer({ port: 0 });
  let child = null;
  let host = null;
  t.after(async () => {
    if (host) await host.close();
    if (child && !child.killed) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
    await server.close();
  });

  let stderr = "";
  child = spawn(
    helper,
    [`ws://127.0.0.1:${server.port}/host-link/connect`, "win-native-test"],
    { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  await waitFor(
    () => listConnectedProfiles().find((row) => row.on === "win-native-test"),
  ).catch((error) => {
    throw new Error(`${error.message}; helper stderr: ${stderr}`);
  });

  host = createHostApi("host-link-windows-native-test-flow");

  const profile = host.profiles.get("win-native-test");
  assert.equal(profile.shell, "cmd");
  assert.deepEqual(profile.capabilities, ["run", "console", "read", "readBytes", "write", "writeBytes", "replace", "patch"]);

  const ok = await host.run(
    { on: "win-native-test", timeoutMs: 5000 },
    "echo native-ok",
  );
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /native-ok/);

  const nonzero = await host.run(
    { on: "win-native-test", timeoutMs: 5000 },
    "cmd.exe /D /C exit /B 7",
  );
  assert.equal(nonzero.status, 7);

  const filePath = path.join(os.tmpdir(), "hostlink-win-native-" + process.pid + ".txt");
  t.after(() => fsp.rm(filePath, { force: true }));
  await host.write({ on: "win-native-test" }, filePath, "native-file-rpc");
  const fileBytes = await host.readBytes({ on: "win-native-test" }, filePath);
  assert.equal(Buffer.from(fileBytes).toString("utf8"), "native-file-rpc");

  const consoleHandle = await host.open({ on: "win-native-test" });
  await consoleHandle.run("set HOSTLINK_NATIVE_TEST=persisted");
  const persisted = await consoleHandle.run("echo %HOSTLINK_NATIVE_TEST%");
  assert.match(persisted.stdout, /persisted/);
  await consoleHandle.close();
});

test("connect.cmd bootstraps the native Windows helper without PowerShell", {
  skip: process.platform !== "win32",
}, async (t) => {
  const helper = fileURLToPath(new URL("./native-bin/windows-x86_64.v5.exe", import.meta.url));
  try {
    await fsp.access(helper);
  } catch {
    t.skip("Windows native HostLink helper is not built");
    return;
  }

  const server = await startHostLinkServer({ port: 0 });
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-cmd-bootstrap-"));
  let child = null;
  let host = null;
  t.after(async () => {
    if (host) await host.close();
    if (child && !child.killed) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const killer = spawn(
        "taskkill.exe",
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, stdio: "ignore" },
      );
      await new Promise((resolve) => killer.once("exit", resolve));
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
    await server.close();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const response = await get({
    port: server.port,
    requestPath: "/host-link/connect.cmd",
  });
  assert.equal(response.status, 200);
  const script = response.body.toString("utf8");
  assert.doesNotMatch(script, /powershell/i);
  const scriptPath = path.join(tempDir, "connect.cmd");
  await fsp.writeFile(scriptPath, response.body);

  let stderr = "";
  child = spawn(
    "cmd.exe",
    ["/D", "/C", scriptPath, "win-cmd-bootstrap-test"],
    {
      cwd: tempDir,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  await waitFor(
    () => listConnectedProfiles().find((row) => row.on === "win-cmd-bootstrap-test"),
    { timeoutMs: 10_000 },
  ).catch((error) => {
    throw new Error(error.message + "; connect.cmd stderr: " + stderr);
  });

  host = createHostApi("host-link-windows-cmd-bootstrap-test-flow");
  const result = await host.run(
    { on: "win-cmd-bootstrap-test", timeoutMs: 5000 },
    "echo cmd-bootstrap-ok",
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /cmd-bootstrap-ok/);

  const cachePath = path.join(tempDir, "windows-x86_64.v5.exe");
  const [cachedHelper, sourceHelper] = await Promise.all([
    fsp.readFile(cachePath),
    fsp.readFile(helper),
  ]);
  assert.deepEqual(cachedHelper, sourceHelper);
});

test("connect.sh in Git Bash runs the native Windows helper with Git Bash's bash", {
  skip: process.platform !== "win32",
}, async (t) => {
  const helper = fileURLToPath(new URL("./native-bin/windows-x86_64.v5.exe", import.meta.url));
  try {
    await fsp.access(helper);
  } catch {
    t.skip("Windows native HostLink helper is not built");
    return;
  }

  const server = await startHostLinkServer({ port: 0 });
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "host-link-sh-bootstrap-"));
  let child = null;
  let host = null;
  t.after(async () => {
    if (host) await host.close();
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const killer = spawn(
        "taskkill.exe",
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, stdio: "ignore" },
      );
      await new Promise((resolve) => killer.once("exit", resolve));
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
    await server.close();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const response = await get({ port: server.port, requestPath: "/host-link/connect.sh" });
  assert.equal(response.status, 200);
  const scriptPath = path.join(tempDir, "connect.sh");
  await fsp.writeFile(scriptPath, response.body);

  let stderr = "";
  child = spawn("sh", [scriptPath, "win-sh-bootstrap-test"], {
    cwd: tempDir,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const missing = await new Promise((resolve) => {
    child.once("error", (error) => resolve(error.code === "ENOENT"));
    child.once("spawn", () => resolve(false));
  });
  if (missing) {
    t.skip("sh (Git Bash) is not on PATH");
    return;
  }
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  await waitFor(
    () => listConnectedProfiles().find((row) => row.on === "win-sh-bootstrap-test"),
    { timeoutMs: 15_000 },
  ).catch((error) => {
    throw new Error(error.message + "; connect.sh stderr: " + stderr);
  });

  host = createHostApi("host-link-windows-sh-bootstrap-test-flow");
  // Git Bash's own bash runs the commands, so the profile is a POSIX shell.
  assert.equal(host.profiles.get("win-sh-bootstrap-test").shell, "sh");
  const result = await host.run(
    { on: "win-sh-bootstrap-test", timeoutMs: 5000 },
    "printf 'sh-bootstrap-%s\\n' \"$((40 + 2))\" | tr a-z A-Z",
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /SH-BOOTSTRAP-42/);
  const nonzero = await host.run({ on: "win-sh-bootstrap-test", timeoutMs: 5000 }, "exit 7");
  assert.equal(nonzero.status, 7);

  const consoleHandle = await host.open({ on: "win-sh-bootstrap-test" });
  await consoleHandle.run("export HOSTLINK_SH_TEST=persisted");
  const persisted = await consoleHandle.run("echo \"$HOSTLINK_SH_TEST\"");
  assert.match(persisted.stdout, /persisted/);
  await consoleHandle.close();
});
