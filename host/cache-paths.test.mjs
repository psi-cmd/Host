import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { DEFAULT_HOST_APPLY_LOG_FILE } from "./apply/log.mjs";
import { DEFAULT_HOST_CACHE_DIR, HOST_PROJECT_ROOT, hostCachePath } from "./cache-paths.mjs";
import { DEFAULT_HOST_MAIL_STORE_FILE } from "./mail-store.mjs";

test("Host-owned caches default under the project-local .cache directory", () => {
  assert.equal(DEFAULT_HOST_CACHE_DIR, path.join(HOST_PROJECT_ROOT, ".cache"));
  assert.equal(hostCachePath("host-apply", "history.jsonl"), DEFAULT_HOST_APPLY_LOG_FILE);
  assert.equal(hostCachePath("host-mail", "history.jsonl"), DEFAULT_HOST_MAIL_STORE_FILE);
});
