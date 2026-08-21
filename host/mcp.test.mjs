import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

function runInlineModule(source) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("stdio process guards keep Node alive after unhandledRejection", async () => {
  const mcpUrl = pathToFileURL(fileURLToPath(new URL("./mcp.mjs", import.meta.url))).href;
  const result = await runInlineModule(`
import { installHostMcpProcessGuards } from ${JSON.stringify(mcpUrl)};
installHostMcpProcessGuards();
Promise.reject(new Error("launch-timeout-fixture"));
await new Promise((resolve) => setTimeout(resolve, 80));
process.stdout.write("survived");
process.exit(0);
`);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "survived");
  assert.match(result.stderr, /unhandledRejection: Error: launch-timeout-fixture/);
});
