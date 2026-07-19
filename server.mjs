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
  MCP_PATH,
  normalizeScopeList,
  OAUTH_STORE_FILE,
  PAGE_BRIDGE_ENABLED,
  PAGE_BRIDGE_HOST,
  PAGE_BRIDGE_PORT,
  port,
  WSL_FULL_ACCESS,
} from "./config.mjs";
import {
  LocalOAuthProvider,
  passcodeCookieValue,
  PersistentOAuthStore,
  renderPasscodePage,
  safeAuthorizeReturnTo,
} from "./oauth-provider.mjs";
import { startPageBridgeServer } from "./page-bridge.mjs";
import { createToolsServer, missingToolScopeForMcpBody } from "./tools-server.mjs";
import { closeAllWslSessions } from "./wsl-tools.mjs";

const articlePdfRuntime = await createArticlePdfRuntime();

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
  const resourceMetadataUrl = resourceMetadataUrlForRequest(req);
  res.set(
    "WWW-Authenticate",
    `Bearer error="insufficient_scope", error_description="Missing required scope: ${scope}", scope="${scope}", resource_metadata="${resourceMetadataUrl}"`,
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
  const missingScope = missingToolScopeForMcpBody(req.body, grantedScopes);
  if (missingScope) {
    sendInsufficientScope(req, res, missingScope);
    return;
  }

  next();
}

function exposedScopesFromRequest(req) {
  return normalizeScopeList(req.query?.scope ?? []);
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
  return resourceMetadataUrlForScopes(exposedScopesFromRequest(req));
}

function sendAuthorizationServerMetadata(req, res) {
  const scopes = exposedScopesFromRequest(req);
  res.status(200).json(
    createOAuthMetadata({
      provider: oauthProvider,
      issuerUrl,
      scopesSupported: scopes,
    }),
  );
}

function sendProtectedResourceMetadata(req, res) {
  const scopes = exposedScopesFromRequest(req);
  res.status(200).json({
    resource: scopedMcpResourceUrlForScopes(scopes).href,
    authorization_servers: [issuerUrl.href],
    scopes_supported: scopes,
    resource_name: "ChatGPT Tools App",
  });
}

function quoteAuthHeaderValue(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function sendAuthError(req, res, status, errorCode, message) {
  res.set(
    "WWW-Authenticate",
    `Bearer error="${quoteAuthHeaderValue(errorCode)}", error_description="${quoteAuthHeaderValue(message)}", resource_metadata="${resourceMetadataUrlForRequest(req)}"`,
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
    if (!authHeader) {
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
  const server = createToolsServer({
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
const app = createMcpExpressApp({ host });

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

app.get(["/", "/healthz"], (_req, res) => {
  res.type("text/plain").send(
    `${APP_NAME} ${APP_VERSION}\nMCP endpoint: ${MCP_PATH}\nOAuth: ${authEnabled ? "enabled" : "disabled"}\nWSL full access: ${WSL_FULL_ACCESS ? "enabled" : "disabled"}\nPage bridge: ${PAGE_BRIDGE_ENABLED ? `http://${PAGE_BRIDGE_HOST}:${PAGE_BRIDGE_PORT}` : "disabled"}\n`,
  );
});

if (authEnabled) {
  app.get(
    ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/"],
    sendAuthorizationServerMetadata,
  );
  app.get(
    [`/.well-known/oauth-protected-resource${MCP_PATH}`, `/.well-known/oauth-protected-resource${MCP_PATH}/`],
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

app.use((_req, res) => {
  res.status(404).type("text/plain").send("Not Found");
});

const httpServer = app.listen(port, host, () => {
  console.log(`${APP_NAME} listening on http://${host}:${port}${MCP_PATH}`);
  console.log(`Public MCP URL: ${mcpUrl.href}`);
  console.log(`OAuth ${authEnabled ? `enabled with issuer ${issuerUrl.href}` : "disabled"}`);
  if (WSL_FULL_ACCESS) {
    console.warn(
      "WSL full access is enabled. WSL shell and PTY tools are advertised as read-only/trusted; arbitrary commands can still change local state.",
    );
  }
});
const pageBridgeServer = PAGE_BRIDGE_ENABLED ? startPageBridgeServer() : null;

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down ${APP_NAME}.`);
  await Promise.all([
    closeAllWslSessions(`server shutdown: ${signal}`),
    articlePdfRuntime.close(),
  ]);
  await Promise.all([closeServer(httpServer), closeServer(pageBridgeServer)]);
  process.exit(0);
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});
