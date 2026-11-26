import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCapabilityStartupHooks } from "./capability-startup.mjs";
import { isSelfProviderCapability, listElevatedStartupHooks } from "./elevated.mjs";

test("capability startup hooks run once each with a load bound to that capability", async () => {
  const loads = [];
  const errors = [];
  const result = await runCapabilityStartupHooks({
    hooks: [{ name: "a", file: "a.mjs", cacheDir: "/cache/a" }, { name: "b", file: "b.mjs", cacheDir: "/cache/b" }],
    importHook: async (file) => ({
      default: file === "a.mjs"
        ? async ({ name, cacheDir, load }) => { assert.equal(cacheDir, "/cache/a"); await load({ id: "h-explicit" }); return name; }
        : async () => { throw new Error("boom"); },
    }),
    load: async (name, host) => { loads.push([name, host.id]); },
    onError: (name, error) => errors.push([name, error.message]),
  });
  assert.deepEqual(result, { ran: ["a"], failed: ["b"] });
  assert.deepEqual(loads, [["a", "h-explicit"]]);
  assert.deepEqual(errors, [["b", "boom"]]);
});

test("meta.json declares Self providers and startup hooks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-capability-meta-"));
  const original = process.env.HOST_ELEVATED_PATH;
  const capability = (name, meta) => {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, "meta.json"), JSON.stringify({ name, summary: name, usageLine: name, ...meta }));
  };
  try {
    capability("zz-test-provider", { selfProvider: true, startup: "startup.mjs" });
    capability("zz-test-plain", {});
    capability("zz-test-escape", { startup: "../outside.mjs" });
    process.env.HOST_ELEVATED_PATH = dir;
    assert.equal(isSelfProviderCapability("zz-test-provider"), true);
    assert.equal(isSelfProviderCapability("zz-test-plain"), false);
    assert.equal(isSelfProviderCapability("no-such-capability"), false);
    fs.rmSync(path.join(dir, "zz-test-escape"), { recursive: true });
    const hook = listElevatedStartupHooks().find((item) => item.name === "zz-test-provider");
    assert.equal(hook.file, path.join(dir, "zz-test-provider", "startup.mjs"));
    assert.equal(listElevatedStartupHooks().some((item) => item.name === "zz-test-plain"), false);
    capability("zz-test-escape", { startup: "../outside.mjs" });
    assert.throws(() => listElevatedStartupHooks(), /must be a file in its folder/);
  } finally {
    if (original === undefined) delete process.env.HOST_ELEVATED_PATH;
    else process.env.HOST_ELEVATED_PATH = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
