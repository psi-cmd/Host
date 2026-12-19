import { parseArgs } from "node:util";
import { authEnabled, MCP_PATH, OAUTH_STORE_FILE, port } from "../../gateway/config.mjs";
import { loadGatewayMcpConfigFile, setGatewayMcpConfigDefaults } from "../../gateway/mcp/config.mjs";
import { CLIENT_TOKEN_NEVER_EXPIRES_AT, ClientTokens } from "../../gateway/oauth/client-tokens.mjs";
import { parseLifetime } from "../../gateway/oauth/lifetime.mjs";
import { hostGatewayMount, HOST_SCOPE } from "../../host/gateway-mount.mjs";
import { resolvePublicOrigin } from "../../shared/public-origin.mjs";
import { ensureLocalToken, localTokenFile, rotateLocalToken } from "../../shared/local-token.mjs";

const usage = `node --run host:token -- issue [--name client] [--scope host] [--ttl 30d]
node --run host:token -- list
node --run host:token -- revoke <id>
node --run host:token -- local [--rotate]

Issue prints a secret once. Use Authorization: Bearer <token> over HTTPS.
One mount per token. Duration units: m, h, d (maximum 365 days), or
--ttl never for a token that does not expire until it is revoked.

local prints the local token, which clients on this machine send to every
mount (see docs/security.md); --rotate replaces it, refusing the old one.`;

async function main([command, ...args]) {
  if (!command || command === "--help") return console.log(usage);
  if (command === "local" && (args.length === 0 || (args.length === 1 && args[0] === "--rotate"))) {
    const file = localTokenFile();
    console.log(args[0] === "--rotate" ? rotateLocalToken(file) : ensureLocalToken(file).token);
    return;
  }
  const origin = resolvePublicOrigin({ fallbackOrigin: `http://localhost:${port}/` });
  const tokens = new ClientTokens(OAUTH_STORE_FILE, new URL(MCP_PATH, origin));
  if (command === "list" && !args.length) {
    const grants = await tokens.list();
    console.log(JSON.stringify(grants.map(({ issuedAt, expiresAt, ...info }) => ({
      ...info, issuedAt: new Date(issuedAt * 1000),
      expiresAt: expiresAt === CLIENT_TOKEN_NEVER_EXPIRES_AT ? "never" : new Date(expiresAt * 1000),
    })), null, 2));
    return;
  }
  if (command === "revoke" && args.length === 1) return tokens.revoke(args[0]);
  if (command !== "issue") throw new Error(usage);
  if (!authEnabled) throw new Error("Token issuance requires MCP authentication. Remove MCP_REQUIRE_AUTH=false.");
  const { values: { scope, name, ttl } } = parseArgs({ args, options: {
    scope: { type: "string", default: HOST_SCOPE },
    name: { type: "string", default: "client" },
    ttl: { type: "string", default: "30d" },
  } });
  if (!name.trim() || name.length > 128) throw new Error("Use a client name of 1 to 128 characters.");
  const seconds = parseLifetime(ttl, { name: "--ttl", maxSeconds: 365 * 86400 });
  setGatewayMcpConfigDefaults(hostGatewayMount());
  const { sources } = loadGatewayMcpConfigFile();
  if (!sources.some(source => source.scope === scope)) throw new Error(`Unknown mount scope: ${scope}`);
  console.log(await tokens.issue({ scope, name: name.trim(), ttl: seconds }));
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
