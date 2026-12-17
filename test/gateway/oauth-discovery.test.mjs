import assert from "node:assert/strict";
import test from "node:test";
import { registerMountScopes } from "../../config.mjs";
import { formatBearerChallenge, scopesFromOAuthQuery } from "../../gateway/oauth/discovery.mjs";

test("scopesFromOAuthQuery reads ?scope= and recovers from ?resource=", () => {
  registerMountScopes(["subagent", "memory_forum"]);
  try {
    assert.deepEqual(scopesFromOAuthQuery({ scope: "subagent" }), ["subagent"]);
    assert.deepEqual(
      scopesFromOAuthQuery({
        resource: "https://home.example.com/mcp?scope=subagent",
      }),
      ["subagent"],
    );
    assert.deepEqual(
      scopesFromOAuthQuery({
        scope: "memory_forum",
        resource: "https://home.example.com/mcp?scope=subagent",
      }),
      ["memory_forum"],
    );
    assert.deepEqual(scopesFromOAuthQuery({}), []);
    assert.deepEqual(scopesFromOAuthQuery({ resource: "https://home.example.com/mcp" }), []);
    assert.deepEqual(scopesFromOAuthQuery({ resource: "not a url" }), []);
  } finally {
    registerMountScopes([]);
  }
});

test("formatBearerChallenge puts scope before resource_metadata", () => {
  const header = formatBearerChallenge({
    error: "invalid_token",
    errorDescription: "Missing Authorization header",
    scopes: ["subagent"],
    resourceMetadataUrl: "https://home.example.com/.well-known/oauth-protected-resource/mcp?scope=subagent",
  });
  assert.match(header, /^Bearer /);
  assert.match(header, /error="invalid_token", /);
  assert.match(header, /scope="subagent", /);
  assert.match(
    header,
    /resource_metadata="https:\/\/home\.example\.com\/\.well-known\/oauth-protected-resource\/mcp\?scope=subagent"/,
  );

  const discoveryHint = formatBearerChallenge({
    scopes: ["subagent"],
    resourceMetadataUrl: "https://home.example.com/.well-known/oauth-protected-resource/mcp?scope=subagent",
  });
  assert.equal(discoveryHint.includes("error="), false);
  assert.match(discoveryHint, /scope="subagent"/);
});
