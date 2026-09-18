#!/usr/bin/env node
import crypto from "node:crypto";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { createArticlePdfRuntime } from "zotero-pdf-downloader";
import {
  APP_NAME,
  APP_VERSION,
  AUTH_COOKIE_NAME,
  AUTH_COOKIE_TTL_MS,
  AUTH_PASSCODE,
  authEnabled,
  host,
  MCP_LOOPBACK_ENABLED,
  MCP_LOOPBACK_HOST,
  MCP_LOOPBACK_PORT,
  MCP_PATH,
  normalizeScopeList,
  OAUTH_STORE_FILE,
  PAGE_BRIDGE_ENABLED,
  PAGE_BRIDGE_HOST,
  PAGE_BRIDGE_PORT,
  port,
  registerMountScopes,
  WSL_FULL_ACCESS,
} from "./config.mjs";
import {
  LocalOAuthProvider,
  passcodeCookieValue,
  PersistentOAuthStore,
  renderPasscodePage,
  safeAuthorizeReturnTo,
} from "./gateway/oauth/provider.mjs";
import { startPageBridgeServer } from "./gateway/page-bridge.mjs";
import { startLoopbackMcpServer } from "./gateway/loopback-mcp.mjs";
import { createHttpForwarder } from "./gateway/http-forward.mjs";
import { createToolsServer, missingToolScopeForMcpBody } from "./gateway/tools-server.mjs";
import { closeAllWslSessions } from "./gateway/wsl-tools.mjs";
import { loadLocalMcpConfigFile, describeUpstream } from "./gateway/local-mcp/config.mjs";
import { formatBearerChallenge, scopesFromOAuthQuery } from "./gateway/oauth/discovery.mjs";
import { httpAccessLog, MCP_HTTP_LOG_FILE } from "./gateway/logging/http-access-log.mjs";
import { createIpBanGuard } from "./gateway/security/ip-ban.mjs";
import {
  closeAllGatewaySessions,
  formatLocalMcpHealthLog,
  getSourceByScope,
  probeAllLocalMcpHealth,
  reloadLocalMcpConfig,
  setLocalMcpSources,
} from "./gateway/local-mcp/gateway.mjs";

const articlePdfRuntime = await createArticlePdfRuntime();

const localMcpConfig = loadLocalMcpConfigFile();
const httpForwarder = createHttpForwarder(localMcpConfig.httpForwards);
registerMountScopes(localMcpConfig.sources.map((source) => source.scope));
setLocalMcpSources(localMcpConfig.sources);
if (localMcpConfig.missing) {
  console.log(`local MCP config not found at ${localMcpConfig.filePath}; continuing without mounts.`);
} else if (localMcpConfig.sources.length === 0) {
  console.log(`local MCP config loaded from ${localMcpConfig.filePath} with 0 sources.`);
} else {
  console.log(
    `local MCP mounts: ${localMcpConfig.sources.map((source) => `${source.scope}→${describeUpstream(source.upstream)}`).join(", ")}`,
  );
  const health = await probeAllLocalMcpHealth();
  for (const row of health) {
    console.log(formatLocalMcpHealthLog(row));
  }
}

function publicMcpUrl() {
  const configured = process.env.MCP_SERVER_URL ?? process.env.MCP_PUBLIC_URL;
  if (!configured) return new URL(`http://localhost:${port}${MCP_PATH}`);

  const url = new URL(configured);
  if (process.env.MCP_SERVER_URL || url.pathname === MCP_PATH || url.pathname.endsWith(`${MCP_PATH}/`)) {
    url.pathname = MCP_PATH;
    url.search = "";
    url.hash = "";
    return url;
  }

  return new URL(MCP_PATH, url);
}

function issuerUrlFor(mcpUrl) {
  const configured = process.env.MCP_OAUTH_ISSUER_URL;
  if (configured) return new URL(configured);

  const issuer = new URL(mcpUrl.href);
  issuer.pathname = "/";
  issuer.search = "";
  issuer.hash = "";
  return issuer;
}

function sendCors(req, res, next) {
  const origin = req.headers.origin;

  function applyCorsHeaders() {
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    } else {
      res.setHeader("Access-Control-Allow-Origin", "*");
    }

    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "authorization, content-type, mcp-session-id, mcp-protocol-version",
    );
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
  }

  applyCorsHeaders();
  const writeHead = res.writeHead.bind(res);
  res.writeHead = (...args) => {
    applyCorsHeaders();
    return writeHead(...args);
  };

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  next();
}

function sendInsufficientScope(req, res, scope) {
  res.set(
    "WWW-Authenticate",
    formatBearerChallenge({
      error: "insufficient_scope",
      errorDescription: `Missing required scope: ${scope}`,
      scopes: [scope],
      resourceMetadataUrl: resourceMetadataUrlForRequest(req),
    }),
  );
  res.status(403).json({
    error: "insufficient_scope",
    error_description: `Missing required scope: ${scope}`,
  });
}

function requireMcpToolScope(req, res, next) {
  if (!authEnabled) {
    next();
    return;
  }

  const grantedScopes = Array.isArray(req.auth?.scopes) ? req.auth.scopes : [];
  const missingScope = missingToolScopeForMcpBody(req.body, grantedScopes, scopesFromQuery(req));
  if (missingScope) {
    sendInsufficientScope(req, res, missingScope);
    return;
  }

  next();
}

const MCP_DISCOVERY_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "tools/list",
  "ping",
]);

function mcpMethodsFromBody(body) {
  const messages = Array.isArray(body) ? body : body ? [body] : [];
  return messages.map((message) => message?.method).filter(Boolean);
}

/** True when the POST body only performs MCP discovery / handshake methods. */
function isMcpDiscoveryOnlyRequest(req) {
  if (req.method !== "POST") return false;
  const methods = mcpMethodsFromBody(req.body);
  return methods.length > 0 && methods.every((method) => MCP_DISCOVERY_METHODS.has(method));
}

/** Scopes from the request query (`?scope=` or RFC 8707 `?resource=`). */
function scopesFromQuery(req) {
  return scopesFromOAuthQuery(req.query);
}

function advertiseOAuthChallenge(req, res) {
  res.set(
    "WWW-Authenticate",
    formatBearerChallenge({
      scopes: scopesFromQuery(req),
      resourceMetadataUrl: resourceMetadataUrlForRequest(req),
    }),
  );
}

/**
 * Scopes that control which tools appear in tools/list.
 * Prefer ?scope=… when present; otherwise fall back to scopes on the bearer token.
 * ChatGPT often OAuth-binds resource=/mcp?scope=X then calls plain /mcp with that token.
 */
function exposedScopesFromRequest(req) {
  const fromQuery = scopesFromQuery(req);
  if (fromQuery.length > 0) return fromQuery;
  return normalizeScopeList(req.auth?.scopes ?? []);
}

function appendScopeQuery(url, scopes) {
  const nextUrl = new URL(url.href);
  nextUrl.search = "";
  for (const scope of scopes) nextUrl.searchParams.append("scope", scope);
  return nextUrl;
}

function scopedMcpResourceUrlForScopes(scopes) {
  return appendScopeQuery(mcpUrl, scopes);
}

function resourceMetadataUrlForScopes(scopes) {
  return appendScopeQuery(new URL(getOAuthProtectedResourceMetadataUrl(mcpUrl)), scopes).href;
}

function resourceMetadataUrlForRequest(req) {
  return resourceMetadataUrlForScopes(scopesFromQuery(req));
}

function resourceNameForScopes(scopes) {
  if (scopes.length === 1) {
    const source = getSourceByScope(scopes[0]);
    if (source?.title) return source.title;
  }
  return "ChatGPT Tools App";
}

function sendAuthorizationServerMetadata(req, res) {
  const scopes = scopesFromQuery(req);
  res.status(200).json(
    createOAuthMetadata({
      provider: oauthProvider,
      issuerUrl,
      scopesSupported: scopes.length > 0 ? scopes : undefined,
    }),
  );
}

function sendProtectedResourceMetadata(req, res) {
  const scopes = scopesFromQuery(req);
  const body = {
    resource: scopedMcpResourceUrlForScopes(scopes).href,
    authorization_servers: [issuerUrl.href],
    resource_name: resourceNameForScopes(scopes),
  };
  if (scopes.length > 0) body.scopes_supported = scopes;
  res.status(200).json(body);
}

function sendAuthError(req, res, status, errorCode, message) {
  if (status === 401) ipBanGuard.recordInvalidBearerAuth(req, res);
  res.set(
    "WWW-Authenticate",
    formatBearerChallenge({
      error: errorCode,
      errorDescription: message,
      scopes: scopesFromQuery(req),
      resourceMetadataUrl: resourceMetadataUrlForRequest(req),
    }),
  );
  res.status(status).json({
    error: errorCode,
    error_description: message,
  });
}

async function authMiddleware(req, res, next) {
  if (!authEnabled) {
    next();
    return;
  }

  try {
    const authHeader = req.headers.authorization;
    // OpenAI Mixed Authentication: initialize / tools/list may run without a bearer.
    // Still advertise WWW-Authenticate scope= so connector registration can see ?scope=.
    // tools/call and other methods still require a token when auth is enabled.
    if (!authHeader) {
      if (isMcpDiscoveryOnlyRequest(req)) {
        advertiseOAuthChallenge(req, res);
        next();
        return;
      }
      sendAuthError(req, res, 401, "invalid_token", "Missing Authorization header");
      return;
    }

    const [type, token] = authHeader.split(" ");
    if (type?.toLowerCase() !== "bearer" || !token) {
      sendAuthError(req, res, 401, "invalid_token", "Invalid Authorization header format, expected 'Bearer TOKEN'");
      return;
    }

    const authInfo = await oauthProvider.verifyAccessToken(token);
    if (typeof authInfo.expiresAt !== "number" || Number.isNaN(authInfo.expiresAt)) {
      sendAuthError(req, res, 401, "invalid_token", "Token has no expiration time");
      return;
    }
    if (authInfo.expiresAt < Date.now() / 1000) {
      sendAuthError(req, res, 401, "invalid_token", "Token has expired");
      return;
    }

    req.auth = authInfo;
    next();
  } catch (error) {
    const errorCode = typeof error?.errorCode === "string" ? error.errorCode : "invalid_token";
    const message = error instanceof Error ? error.message : String(error);
    sendAuthError(req, res, errorCode === "invalid_token" ? 401 : 400, errorCode, message);
  }
}

async function handleMcpRequest(req, res) {
  const server = await createToolsServer({
    articlePdfRuntime,
    enabledAuth: authEnabled,
    exposedScopes: exposedScopesFromRequest(req),
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("close", () => {
    transport.close();
    server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("Error handling MCP request:", error);
    if (!res.headersSent) {
      res.status(500).send("Internal server error");
    }
  }
}

const mcpUrl = publicMcpUrl();
const issuerUrl = issuerUrlFor(mcpUrl);
const oauthStore = new PersistentOAuthStore(OAUTH_STORE_FILE);
const oauthProvider = new LocalOAuthProvider(mcpUrl, oauthStore, { issuerUrl, authPasscode: AUTH_PASSCODE });
const ipBanGuard = createIpBanGuard();
const app = createMcpExpressApp({ host });

app.use(httpAccessLog);
app.use(ipBanGuard.middleware);
app.use(sendCors);
app.use(express.urlencoded({ extended: false }));

app.post("/oauth-passcode", (req, res) => {
  if (!AUTH_PASSCODE) {
    res.status(404).type("text/plain").send("Not Found");
    return;
  }

  const returnTo = safeAuthorizeReturnTo(req.body?.returnTo ?? "/authorize", issuerUrl);
  const submitted = Buffer.from(String(req.body?.passcode ?? ""));
  const expected = Buffer.from(String(AUTH_PASSCODE));
  const ok = submitted.length === expected.length && crypto.timingSafeEqual(submitted, expected);

  if (!ok) {
    ipBanGuard.recordInvalidAuth(req, res);
    renderPasscodePage(res, returnTo, "Invalid passcode.");
    return;
  }

  res.cookie(AUTH_COOKIE_NAME, passcodeCookieValue(AUTH_PASSCODE), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: AUTH_COOKIE_TTL_MS,
    path: "/",
  });

  res.redirect(302, returnTo);
});

function isLoopbackRemoteAddress(addr) {
  const text = String(addr || "").trim().toLowerCase();
  return text === "127.0.0.1" || text === "::1" || text === ":ffff:127.0.0.1" || text.endsWith(":127.0.0.1");
}

function requireLoopback(req, res, next) {
  if (isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
    next();
    return;
  }
  res.status(403).type("text/plain").send("loopback only");
}

async function handleLocalMcpReload(req, res) {
  try {
    const scopes = req.query.scope ?? req.query.scopes ?? req.body?.scope ?? req.body?.scopes;
    const result = await reloadLocalMcpConfig({ scopes });
    httpForwarder.setRoutes(result.httpForwards);
    for (const row of result.health) {
      console.log(formatLocalMcpHealthLog(row));
    }
    res.json(result);
  } catch (error) {
    res.status(400).json({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

app.get(["/", "/healthz"], (_req, res) => {
  res.type("text/plain").send(
    `${APP_NAME} ${APP_VERSION}\nMCP endpoint: ${MCP_PATH}\nOAuth: ${authEnabled ? "enabled" : "disabled"}\nWSL full access: ${WSL_FULL_ACCESS ? "enabled" : "disabled"}\nPage bridge: ${PAGE_BRIDGE_ENABLED ? `http://${PAGE_BRIDGE_HOST}:${PAGE_BRIDGE_PORT}` : "disabled"}\n`,
  );
});

app.get("/v1/local-mcp/reload", requireLoopback, handleLocalMcpReload);
app.post("/v1/local-mcp/reload", requireLoopback, express.json({ limit: "32kb" }), handleLocalMcpReload);
app.use((req, res, next) => httpForwarder.handle(req, res, next));

if (authEnabled) {
  // OpenAI/MCP clients try RFC 8414 path insertion and path-append, not only the origin well-known.
  app.get(
    [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/",
      `/.well-known/oauth-authorization-server${MCP_PATH}`,
      `/.well-known/oauth-authorization-server${MCP_PATH}/`,
      `${MCP_PATH}/.well-known/oauth-authorization-server`,
      `${MCP_PATH}/.well-known/oauth-authorization-server/`,
    ],
    sendAuthorizationServerMetadata,
  );
  app.get(
    ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/"],
    (req, res) => {
      // Origin PRM without ?scope=/resource= would advertise the unscoped /mcp resource and
      // hide the connector's intended mount. 404 so clients fall back to WWW-Authenticate.
      if (scopesFromQuery(req).length === 0) {
        res.status(404).type("text/plain").send("Not Found");
        return;
      }
      sendProtectedResourceMetadata(req, res);
    },
  );
  app.get(
    [
      `/.well-known/oauth-protected-resource${MCP_PATH}`,
      `/.well-known/oauth-protected-resource${MCP_PATH}/`,
      `${MCP_PATH}/.well-known/oauth-protected-resource`,
      `${MCP_PATH}/.well-known/oauth-protected-resource/`,
    ],
    sendProtectedResourceMetadata,
  );

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: [],
      resourceName: "ChatGPT Tools App",
      clientRegistrationOptions: {
        rateLimit: false,
      },
      authorizationOptions: {
        rateLimit: false,
      },
      tokenOptions: {
        rateLimit: false,
      },
      revocationOptions: {
        rateLimit: false,
      },
    }),
  );
}

app.post(MCP_PATH, authMiddleware, requireMcpToolScope, handleMcpRequest);
app.get(MCP_PATH, authMiddleware, handleMcpRequest);
app.delete(MCP_PATH, authMiddleware, handleMcpRequest);

app.use((req, res) => {
  ipBanGuard.banUnauthenticatedScan(req, res);
  res.status(404).type("text/plain").send("Not Found");
});

const httpServer = app.listen(port, host, () => {
  console.log(`${APP_NAME} listening on http://${host}:${port}${MCP_PATH}`);
  console.log(`Public MCP URL: ${mcpUrl.href}`);
  console.log(`OAuth ${authEnabled ? `enabled with issuer ${issuerUrl.href}` : "disabled"}`);
  console.log(`HTTP access log: ${MCP_HTTP_LOG_FILE}`);
  if (WSL_FULL_ACCESS) {
    console.warn(
      "WSL full access is enabled. WSL shell and PTY tools are advertised as read-only/trusted; arbitrary commands can still change local state.",
    );
  }
});
httpForwarder.attach(httpServer);
const pageBridgeServer = PAGE_BRIDGE_ENABLED ? startPageBridgeServer() : null;
const loopbackMcpServer = MCP_LOOPBACK_ENABLED
  ? startLoopbackMcpServer({
      articlePdfRuntime,
      host: MCP_LOOPBACK_HOST,
      port: MCP_LOOPBACK_PORT,
    })
  : null;
function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down ${APP_NAME}.`);
  httpForwarder.close();
  await Promise.all([
    closeAllWslSessions(`server shutdown: ${signal}`),
    closeAllGatewaySessions(),
    articlePdfRuntime.close(),
  ]);
  await Promise.all([
    closeServer(httpServer),
    closeServer(pageBridgeServer),
    closeServer(loopbackMcpServer),
  ]);
  process.exit(0);
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGHUP", () => {
  void (async () => {
    console.log("Received SIGHUP; reloading local_mcp.json mounts.");
    try {
      const result = await reloadLocalMcpConfig();
      httpForwarder.setRoutes(result.httpForwards);
      for (const row of result.health) {
        console.log(formatLocalMcpHealthLog(row));
      }
      if (result.missing) {
        console.log(`local MCP config not found at ${result.filePath}; mounts cleared.`);
      }
    } catch (error) {
      console.error(`local MCP reload failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
});
