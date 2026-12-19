import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { watchGatewayMcpConfig } from "./config-watch.mjs";

async function until(predicate, ms = 4000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the watcher");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("a changed gateway_mcp.json is applied once and an unchanged write is ignored", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-watch-"));
  const file = path.join(dir, "gateway_mcp.json");
  fs.writeFileSync(file, '{"sources":[]}');
  const reloads = [];
  const errors = [];
  let attempt = 0;
  const watcher = watchGatewayMcpConfig({
    filePath: file,
    debounceMs: 50,
    reload: async () => {
      attempt += 1;
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("broken")) throw new Error("Kept existing gateway MCP mounts");
      return { attempt };
    },
    onReload: (result) => reloads.push(result),
    onError: (error) => errors.push(error.message),
  });
  t.after(() => {
    watcher.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  fs.writeFileSync(file, '{"sources":[]}');
  await new Promise((resolve) => setTimeout(resolve, 200));
  await watcher.settled();
  assert.equal(attempt, 0, "rewriting the same bytes does not reload");

  fs.writeFileSync(file, '{"sources":[],"httpForwards":[]}');
  await until(() => reloads.length === 1);

  fs.writeFileSync(file, "broken");
  await until(() => errors.length === 1);
  assert.match(errors[0], /Kept existing/);

  fs.rmSync(file);
  await until(() => reloads.length === 2);
});
