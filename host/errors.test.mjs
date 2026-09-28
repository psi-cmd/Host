import assert from "node:assert/strict";
import test from "node:test";
import { errorCodeOf, HostError } from "./errors.mjs";

test("HostError carries code, details, flow and cause", () => {
  const cause = new Error("low level");
  const error = new HostError("PATCH_NO_HUNK_MATCH", "no match", { cause, details: { hunk: 1 }, flowId: "f1" });
  assert.equal(error.code, "PATCH_NO_HUNK_MATCH");
  assert.equal(error.cause, cause);
  assert.deepEqual(error.toJSON(), { code: "PATCH_NO_HUNK_MATCH", message: "no match", details: { hunk: 1 } });
  assert.equal(error.flowId, "f1");
  assert.equal(new HostError("", "x").code, "HOST_ERROR");
});

test("wrap keeps the original code and cause instead of rebuilding from the message", () => {
  const original = Object.assign(new Error("gone"), { code: "ENOENT", details: { path: "/x" } });
  const wrapped = HostError.wrap(original, { flowId: "f1" });
  assert.equal(wrapped.code, "ENOENT");
  assert.equal(wrapped.message, "gone");
  assert.equal(wrapped.cause, original);
  assert.deepEqual(wrapped.details, { path: "/x" });
  assert.equal(HostError.wrap("plain").code, "HOST_ERROR");
  assert.equal(HostError.wrap(original, { code: "HOST_READ_FAILED" }).code, "HOST_READ_FAILED");
  assert.equal(errorCodeOf({ code: 42 }), null);
});
