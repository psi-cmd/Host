import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveReadmeFirst } from "./mcp.mjs";
import { closeAllHostSessions, runHostEdit } from "./runtime.mjs";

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

const README_FIXTURE = `# Host fixture

## Pinned invariants

- keep the flow id
- each apply is fresh JS

## Detailed syntax

detail-a
`;

test("README_FIRST returns full text once per flow per effective manual hash", () => {
  const first = resolveReadmeFirst({ manualText: README_FIXTURE });
  assert.match(first.id, /^h[0-9a-f]{8}$/);
  assert.equal(first.full, true);
  assert.match(first.text, /detail-a/);

  const same = resolveReadmeFirst({ id: first.id, manualText: README_FIXTURE });
  assert.equal(same.full, false);
  assert.match(same.text, /pinned invariants only/);
  assert.match(same.text, /keep the flow id/);
  assert.doesNotMatch(same.text, /Detailed syntax|detail-a/);

  const changedManual = README_FIXTURE.replace("detail-a", "detail-b");
  const changed = resolveReadmeFirst({ id: first.id, manualText: changedManual });
  assert.equal(changed.full, true);
  assert.match(changed.text, /detail-b/);

  const changedAgain = resolveReadmeFirst({ id: first.id, manualText: changedManual });
  assert.equal(changedAgain.full, false);

  const otherFlow = resolveReadmeFirst({ id: "hreadme02", manualText: changedManual });
  assert.equal(otherFlow.full, true);
});

test("id-less host_apply allocation does not create a README receipt", async () => {
  try {
    const apply = await runHostEdit("return host.id;");
    const readme = resolveReadmeFirst({ id: apply.id, manualText: README_FIXTURE });
    assert.equal(readme.full, true);
    assert.match(readme.text, /detail-a/);
  } finally {
    await closeAllHostSessions("test done");
  }
});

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
