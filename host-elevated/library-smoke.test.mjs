import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DEFAULT_HOST_ELEVATED_DIR, importElevatedFactory } from "#host/elevated.mjs";

// Every capability folder in this checkout, whichever set it is.
const CAPABILITIES = fs.readdirSync(DEFAULT_HOST_ELEVATED_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(DEFAULT_HOST_ELEVATED_DIR, entry.name, "meta.json")))
  .map((entry) => entry.name);

test("the capability library is not empty", () => {
  assert.ok(CAPABILITIES.length > 0);
});

for (const name of CAPABILITIES) {
  test(`${name}: meta.json, doc.md and an importable Host ESM factory`, async () => {
    const dir = path.join(DEFAULT_HOST_ELEVATED_DIR, name);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    assert.equal(meta.name, name);
    assert.equal(typeof meta.summary, "string");
    assert.ok(fs.existsSync(path.join(dir, "doc.md")), "doc.md");
    const factory = await importElevatedFactory(path.join(dir, "create.mjs"));
    assert.equal(typeof factory, "function");
  });
}
