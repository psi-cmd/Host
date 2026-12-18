import assert from "node:assert/strict";
import test from "node:test";
import { listMissingRequirements, missingRequirement, TEST_REQUIREMENTS } from "./requirements.mjs";

// Always passes; its diagnostics list the tools this machine lacks, so a run
// with skipped tests says which components to install to run them.
test("test requirements on this machine", (t) => {
  const missing = listMissingRequirements();
  if (missing.length === 0) {
    t.diagnostic("all test requirements are installed");
    return;
  }
  t.diagnostic(`${missing.length} test requirement(s) missing; tests that need them were skipped:`);
  for (const { label, install } of missing) t.diagnostic(`  - ${label} (install: ${install})`);
});

test("missingRequirement names each missing requirement and rejects unknown keys", () => {
  for (const key of Object.keys(TEST_REQUIREMENTS)) {
    const reason = missingRequirement(key);
    if (reason) assert.match(reason, new RegExp(`^requirement missing: .*${TEST_REQUIREMENTS[key].label.replace(/[()]/g, "\\$&")}`));
  }
  assert.throws(() => missingRequirement("no-such-tool"), /unknown test requirement/);
});
