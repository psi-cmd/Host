import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const windows = process.platform === "win32";
const bash = windows ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git/bin/bash.exe") : "bash";
const powershell = windows ? "powershell.exe" : "pwsh";
const launchers = [
  { name: "node", command: process.execPath, args: (app) => [path.join(app, "server.mjs")] },
  { name: "bash", command: bash, args: (app) => [path.join(app, "run_server.sh").replaceAll("\\", "/")] },
  { name: "powershell", command: powershell, args: (app) => ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(app, "run_server.ps1")] },
];

async function reservePort() {
  const server = net.createServer();
  server.listen({ port: 0, host: "::", ipv6Only: false });
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

for (const launcher of launchers) {
  const available = launcher.name === "node" || spawnSync(launcher.command,
    launcher.name === "powershell" ? ["-NoProfile", "-Command", "exit 0"] : ["--version"],
    { windowsHide: true, stdio: "ignore" }).status === 0;

  for (const override of [undefined, "127.0.0.1"]) {
    test(`${launcher.name} starts from another directory with ${override ? "explicit IPv4 HOST" : "default dual stack"}`, { skip: !available, timeout: 20000 }, async (t) => {
      const scratch = path.join(root, ".scratch");
      fs.mkdirSync(scratch, { recursive: true });
      const temp = fs.mkdtempSync(path.join(scratch, "listener-test-"));
      const app = path.join(temp, "app");
      const cwd = path.join(temp, "outside");
      fs.mkdirSync(path.join(app, "data"), { recursive: true });
      fs.mkdirSync(cwd);
      // Exercise the unchanged wrapper bytes against the real application entry point.
      for (const file of ["run_server.ps1", "run_server.sh"]) fs.copyFileSync(path.join(root, file), path.join(app, file));
      fs.writeFileSync(path.join(app, "server.mjs"), `await import(${JSON.stringify(new URL("../../server.mjs", import.meta.url).href)});\n`);
      fs.writeFileSync(path.join(temp, "gateway-mcp.json"), '{"sources":[]}');
      const port = await reservePort();
      const env = {
        ...process.env, PORT: String(port), HOST_SECRETS_FILE: path.join(temp, "no-secrets.env"),
        MCP_GATEWAY_MCP_FILE: path.join(temp, "gateway-mcp.json"), MCP_REQUIRE_AUTH: "false",
        MCP_PAGE_BRIDGE_ENABLED: "false", MCP_LOOPBACK_ENABLED: "false",
        MCP_HTTP_LOG_ENABLED: "false", MCP_HTTP_LOG_CONSOLE: "false",
        MCP_OAUTH_STORE_FILE: path.join(temp, "oauth.json"), MCP_PUBLIC_ORIGIN: "http://localhost",
      };
      delete env.HOST;
      if (override) env.HOST = override;
      const child = spawn(launcher.command, launcher.args(app), { cwd, env, windowsHide: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      t.after(async () => {
        if (child.exitCode === null) {
          const exited = once(child, "exit");
          if (windows) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          else process.kill(-child.pid, "SIGTERM");
          await exited;
        }
        // Only this test's freshly allocated directory is removed.
        assert.ok(temp.startsWith(scratch + path.sep));
        fs.rmSync(temp, { recursive: true, force: true });
      });
      let ready = false;
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) assert.fail(`Startup exited ${child.exitCode}: ${output}`);
        try {
          const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) });
          if (response.ok) { ready = true; break; }
        } catch { /* The child has not opened its listener yet. */ }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(ready, `IPv4 listener did not become ready: ${output}`);
      if (!override) {
        const response = await fetch(`http://[::1]:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
        assert.equal(response.status, 200);
      } else {
        await assert.rejects(fetch(`http://[::1]:${port}/healthz`, { signal: AbortSignal.timeout(1000) }));
      }
    });
  }
}
