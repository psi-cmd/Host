import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DEFAULT_HOST_ELEVATED_DIR, importElevatedFactory } from "../host/elevated.mjs";

const LIBRARY = DEFAULT_HOST_ELEVATED_DIR;
const NAMES = ["bilibili-observer", "youtube-observer", "chatgpt", "doi-article", "scholar-lab", "example-workbench"];

test("existing elevated capabilities import as Host ESM factories", async () => {
  const loaded = [];
  for (const name of NAMES) {
    const file = path.join(LIBRARY, name, "create.mjs");
    if (!fs.existsSync(file)) continue;
    const factory = await importElevatedFactory(file);
    assert.equal(typeof factory, "function", name);
    loaded.push(name);
  }
  assert.ok(loaded.includes("bilibili-observer"));
  assert.deepEqual(
    loaded,
    NAMES.filter((name) => fs.existsSync(path.join(LIBRARY, name, "create.mjs"))),
  );
});

test("bilibili-observer factory is thin; runtime owns direct API and WSL fallback", () => {
  const file = path.join(LIBRARY, "bilibili-observer", "create.mjs");
  const source = fs.readFileSync(file, "utf8");
  const runtime = fs.readFileSync(new URL("./bilibili-observer/runtime.mjs", import.meta.url), "utf8");
  assert.match(source, /\.\/runtime\.mjs/);
  assert.match(source, /host, secrets/);
  assert.equal(source.includes("process.env.BILIBILI_SESSDATA"), false);
  assert.match(runtime, /import sharp from "sharp"/);
  assert.match(runtime, /loadedSecrets\.BILIBILI_COOKIE/);
  assert.equal(runtime.includes("helper.mjs"), false);
  assert.match(runtime, /on: "wsl-ubuntu"/);
  assert.equal(runtime.includes("kind: \"wsl\""), false);
  assert.equal(runtime.includes("distro: \"Ubuntu\""), false);
  assert.equal(runtime.includes("distro: 'debian'"), false);
  assert.equal(runtime.includes('distro: "debian"'), false);
});
