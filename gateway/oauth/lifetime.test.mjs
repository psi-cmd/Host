import assert from "node:assert/strict";
import test from "node:test";
import { parseLifetime } from "./lifetime.mjs";

test("lifetimes parse minutes, hours, days and never", () => {
  assert.equal(parseLifetime("30m"), 1800);
  assert.equal(parseLifetime(" 1H "), 3600);
  assert.equal(parseLifetime("30d"), 30 * 86400);
  assert.equal(parseLifetime("never"), null);
  assert.equal(parseLifetime("0"), null);
  assert.equal(parseLifetime("", { fallback: "1h" }), 3600);
  assert.throws(() => parseLifetime("1w", { name: "MCP_ACCESS_TOKEN_TTL" }), /MCP_ACCESS_TOKEN_TTL must be a duration/);
  assert.throws(() => parseLifetime("400d", { maxSeconds: 365 * 86400 }), /up to 365d/);
});
