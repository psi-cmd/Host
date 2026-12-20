import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { createMcpHandler, isLegacyRequest } from "@modelcontextprotocol/server";
import { authEnabled, normalizeScopeList } from "./config.mjs";
import { scopesFromOAuthQuery } from "./oauth/discovery.mjs";
import { createToolsServer } from "./tools-server.mjs";

/**
 * The mount scopes whose tools a request sees: its ?scope= (or its resource's),
 * else its token's. ChatGPT often binds OAuth to resource=/mcp?scope=X and then
 * calls plain /mcp with that token.
 */
export function exposedScopesFor(query, authInfo) {
  const fromQuery = scopesFromOAuthQuery(query);
  if (fromQuery.length > 0) return fromQuery;
  return normalizeScopeList(authInfo?.scopes ?? []);
}

function logError(error) {
  console.error("Error handling MCP request:", error);
}

/**
 * The express handler for the gateway's MCP endpoint. Each request gets its
 * own tools server. MCP 2026-07-28 requests, which carry their protocol in a
 * per-request _meta envelope, are answered by the SDK's handler; 2025-era
 * requests keep the stateless JSON answers the endpoint has always given.
 * The auth middleware in front sets req.auth.
 */
export function createMcpEndpoint({ publicOrigin, enabledAuth = authEnabled } = {}) {
  const modern = toNodeHandler(
    createMcpHandler(({ authInfo, requestInfo }) => {
      const params = new URL(requestInfo?.url ?? "/", "http://localhost").searchParams;
      return createToolsServer({
        enabledAuth,
        exposedScopes: exposedScopesFor({ scope: params.getAll("scope"), resource: params.getAll("resource") }, authInfo),
        publicOrigin,
      });
    }, { legacy: "reject", onerror: logError }),
    { onerror: logError },
  );

  return async function handleMcpRequest(req, res) {
    try {
      if (!(await isLegacyRequest(await toWebRequest(req, req.body), req.body))) {
        await modern(req, res, req.body);
        return;
      }
      const server = createToolsServer({
        enabledAuth,
        exposedScopes: exposedScopesFor(req.query, req.auth),
        publicOrigin,
      });
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logError(error);
      if (!res.headersSent) res.status(500).send("Internal server error");
    }
  };
}
