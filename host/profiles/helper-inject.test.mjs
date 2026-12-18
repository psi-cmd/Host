import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { hostCachePath } from "../cache-paths.mjs";
import { cachedProfileHelperExists, injectCachedProfileHelper, profileHelperCacheInfo, profileHelperRepairError } from "./helper-inject.mjs";

const helper = `inject-test-helper-${process.pid}`;
const dir = hostCachePath("profile", helper);

async function execute(source) {
  try {
    return { status: 0, value: await eval(source) };
  } catch (error) {
    return { status: 1, error };
  }
}

test.afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete globalThis.__profileInjectTest;
});

test("profile helper cache defaults to .cache/profile/<tool>", () => {
  assert.deepEqual(profileHelperCacheInfo("feishu-js"), {
    on: "feishu-js",
    helper: "feishu",
    cacheDir: ".cache/profile/feishu",
    entry: "helper.js",
    state: "state.json",
  });
});

test("cached profile helper source is injected and returned state is persisted", async () => {
  const source = `async ({ cache }) => {
    const count = Number(cache.count || 0) + 1;
    globalThis.__profileInjectTest = count;
    return { cache: { count }, value: { count } };
  }`;

  const first = await injectCachedProfileHelper("inject-test-js", { helper, source }, execute);
  assert.equal(first.source, "updated");
  assert.equal(first.stateUpdated, true);
  assert.deepEqual(first.value, { count: 1 });
  assert.equal(globalThis.__profileInjectTest, 1);

  const second = await injectCachedProfileHelper("inject-test-js", { helper }, execute);
  assert.equal(second.source, "cached");
  assert.deepEqual(second.value, { count: 2 });
  assert.equal(globalThis.__profileInjectTest, 2);

  const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.deepEqual(state, { count: 2 });
});


test("helper cache presence and repair error point back to previous implementation", () => {
  assert.equal(cachedProfileHelperExists("inject-test-js", { helper }), false);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "helper.js"), "async () => ({ value: true })", "utf8");
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ bindings: { service: { moduleId: "7", confidence: 0.72 } } }), "utf8");
  assert.equal(cachedProfileHelperExists("inject-test-js", { helper }), true);
  const error = profileHelperRepairError("inject-test-js", { helper }, new Error("locator drift"));
  assert.equal(error.code, "PROFILE_HELPER_AUTO_INJECT");
  assert.match(error.message, /previous helper implementation/i);
  assert.match(error.message, /helper\.js/);
  assert.match(error.message, /moduleId/);
  assert.match(error.hint, /preserve working locator knowledge/i);
});
