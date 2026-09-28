import assert from "node:assert/strict";
import test from "node:test";
import { processServices } from "./services.mjs";

test("processServices creates each keyed service once and shares it", () => {
  let created = 0;
  const a = processServices.get("test.services.counter", () => ({ n: ++created }));
  const b = processServices.get("test.services.counter", () => ({ n: ++created }));
  assert.equal(a, b);
  assert.equal(created, 1);
  const map = processServices.map("test.services.map");
  map.set("k", 1);
  assert.equal(processServices.map("test.services.map").get("k"), 1);
  assert.ok(processServices.has("test.services.map"));
  assert.ok(processServices.keys().includes("test.services.counter"));
});

test("the registry survives a second copy of the module", async () => {
  processServices.map("test.services.shared").set("v", 42);
  const copy = await import(`./services.mjs?copy=${Date.now()}`);
  assert.equal(copy.processServices.map("test.services.shared").get("v"), 42);
});
