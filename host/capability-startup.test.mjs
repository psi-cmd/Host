import assert from "node:assert/strict";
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
  assert.equal(isSelfProviderCapability("chatgpt"), true);
  assert.equal(isSelfProviderCapability("claude"), true);
  assert.equal(isSelfProviderCapability("gitnexus"), false);
  assert.equal(isSelfProviderCapability("no-such-capability"), false);
  const chatgpt = listElevatedStartupHooks().find((hook) => hook.name === "chatgpt");
  assert.match(chatgpt.file.split(path.sep).join("/"), /host-elevated\/chatgpt\/startup\.mjs$/);
});
