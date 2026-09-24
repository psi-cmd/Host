import assert from "node:assert/strict";
import test from "node:test";
import { normalizePublicOrigin, resolvePublicOrigin } from "./public-origin.mjs";

test("normalizePublicOrigin keeps only the HTTP(S) origin", () => {
  assert.equal(normalizePublicOrigin("https://tools.example/mcp?x=1#y").href, "https://tools.example/");
  assert.equal(normalizePublicOrigin("http://localhost:10820/path").href, "http://localhost:10820/");
  assert.throws(() => normalizePublicOrigin("ws://tools.example/"), /http:\/\/ or https:\/\//);
  assert.throws(() => normalizePublicOrigin("https://tools.example}/"), /invalid hostname/);
});

test("resolvePublicOrigin prefers the single canonical environment variable", () => {
  const origin = resolvePublicOrigin({
    env: {
      MCP_PUBLIC_ORIGIN: "https://canonical.example/base",
      MCP_SERVER_URL: "https://legacy-server.example/mcp",
      MCP_OAUTH_ISSUER_URL: "https://legacy-issuer.example/",
    },
  });
  assert.equal(origin.href, "https://canonical.example/");
});

test("resolvePublicOrigin accepts legacy URL variables only as origin fallbacks", () => {
  assert.equal(resolvePublicOrigin({ env: { MCP_SERVER_URL: "https://server.example/mcp" } }).href, "https://server.example/");
  assert.equal(resolvePublicOrigin({ env: { MCP_PUBLIC_URL: "https://public.example/base" } }).href, "https://public.example/");
  assert.equal(resolvePublicOrigin({ env: { MCP_OAUTH_ISSUER_URL: "https://issuer.example/oauth" } }).href, "https://issuer.example/");
  assert.equal(resolvePublicOrigin({ env: {}, fallbackOrigin: "http://localhost:8787/" }).href, "http://localhost:8787/");
});
