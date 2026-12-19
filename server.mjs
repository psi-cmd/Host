#!/usr/bin/env node
import crypto from "node:crypto";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import {
  APP_NAME,
  APP_VERSION,
  AUTH_COOKIE_NAME,
  AUTH_COOKIE_TTL_MS,
  AUTH_PASSCODE,
  MCP_TRUST_PROXY,
  PASSCODE_LIMIT_FAILURES,
  PASSCODE_LIMIT_WINDOW_MS,
  authEnabled,
  getKnownScopes,
  host,
  MCP_PATH,
  NON_EXPIRING_TOKEN_EXPIRES_AT,
  normalizeScopeList,
  OAUTH_STORE_FILE,
  port,
  registerMountScopes,
} from "./gateway/config.mjs";
import {
  LocalOAuthProvider,
  passcodeCookieValue,
  PersistentOAuthStore,
  renderPasscodePage,
  safeAuthorizeReturnTo,
} from "./gateway/oauth/provider.mjs";
import { modernMcpCompat } from "./gateway/mcp/modern-compat.mjs";
import {
  createLocalTokenVerifier,
  ensureLocalToken,
  LOCAL_TOKEN_PREFIX,
  localTokenExposure,
  localTokenFile,
} from "./shared/local-token.mjs";
import { ClientTokens } from "./gateway/oauth/client-tokens.mjs";
import { createHttpForwarder } from "./gateway/http-forward.mjs";
import { resolvePublicOrigin } from "./shared/public-origin.mjs";
import { HOST_DISPLAY_NAME, HOST_ICON_FILE, HOST_ICON_PATH } from "./shared/host-brand.mjs";
import { createToolsServer, missingToolScopeForMcpBody } from "./gateway/tools-server.mjs";
import {
  describeUpstream,
  loadOptionalGatewayMcpConfigFile,
  setGatewayMcpConfigDefaults,
} from "./gateway/mcp/config.mjs";
import { hostGatewayMount } from "./host/gateway-mount.mjs";
import { watchGatewayMcpConfig } from "./gateway/mcp/config-watch.mjs";
import { formatBearerChallenge, scopesFromOAuthQuery } from "./gateway/oauth/discovery.mjs";
import { httpAccessLog, MCP_HTTP_LOG_FILE } from "./gateway/logging/http-access-log.mjs";
import { rateLimit } from "express-rate-limit";
import { trustProxySetting } from "./gateway/security/trust-proxy.mjs";
import { isLoopbackHost, unsafeListenReasons } from "./gateway/security/listen-guard.mjs";
import {
  closeAllGatewaySessions,
  formatGatewayMcpHealthLog,
  getSourceByScope,
  probeAllGatewayMcpHealth,
  reloadGatewayMcpConfig,
  setGatewayMcpSources,
} from "./gateway/mcp/gateway.mjs";

// Refuse to start, before any mount is spawned, when another machine could
// reach Host without a passcode.
const listenProblems = unsafeListenReasons({
  host,
  authEnabled,
  passcode: AUTH_PASSCODE,
  publicOrigin: resolvePublicOrigin(),
});
if (listenProblems.length > 0) {
  for (const problem of listenProblems) console.error(`${APP_NAME} will not start: ${problem}`);
  process.exit(1);
}

// Clients on this machine authenticate with the local token, which only this
// account can read. It is created once and kept until it is rotated.
const localTokenPath = localTokenFile();
const { created: localTokenCreated } = ensureLocalToken(localTokenPath);
const localToken = createLocalTokenVerifier(localTokenPath);
if (localTokenCreated) console.log(`Created the local token ${localTokenPath}. Show it with: npm run host:token -- local`);
const localTokenWarning = localTokenExposure(localTokenPath);
if (localTokenWarning) console.warn(`Local token: ${localTokenWarning}`);

// Host is mounted unless gateway_mcp.json defines its scope or forward itself.
setGatewayMcpConfigDefaults(hostGatewayMount());
const gatewayMcpConfig = loadOptionalGatewayMcpConfigFile();
const httpForwarder = createHttpForwarder(gatewayMcpConfig.httpForwards);
registerMountScopes(gatewayMcpConfig.sources.map((source) => source.scope));
setGatewayMcpSources(gatewayMcpConfig.sources);
if (gatewayMcpConfig.missing) {
  console.log(`gateway MCP config not found at ${gatewayMcpConfig.filePath}; using the built-in mounts.`);
}
if (gatewayMcpConfig.sources.length === 0) {
  console.log(`gateway MCP config loaded from ${gatewayMcpConfig.filePath} with 0 sources.`);
} else {
  console.log(
    `gateway MCP mounts: ${gatewayMcpConfig.sources.map((source) => `${source.scope}→${describeUpstream(source.upstream)}`).join(", ")}`,
  );
  const health = await probeAllGatewayMcpHealth();
  for (const row of health) {
    console.log(formatGatewayMcpHealthLog(row));
  }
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
  "server/discover",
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
  return HOST_DISPLAY_NAME;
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

    if (token.startsWith(LOCAL_TOKEN_PREFIX)) {
      if (!localToken.matches(token)) {
        sendAuthError(req, res, 401, "invalid_token", "Invalid local token");
        return;
      }
      // Every mount; ?scope= still selects the catalog.
      req.auth = { token, clientId: "host-local", scopes: getKnownScopes(), expiresAt: NON_EXPIRING_TOKEN_EXPIRES_AT };
      next();
      return;
    }

    const manual = token.startsWith("host_");
    const authInfo = manual ? await clientTokens.verify(token) : await oauthProvider.verifyAccessToken(token);
    if (manual) {
      const [scope] = authInfo.scopes;
      const requested = scopesFromOAuthQuery(req.query, { knownOnly: false });
      const outside = requested.find(value => value !== scope);
      if (!getSourceByScope(scope) || outside) {
        return sendInsufficientScope(req, res, outside && getSourceByScope(outside) ? outside : scope);
      }
    }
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
    enabledAuth: authEnabled,
    exposedScopes: exposedScopesFromRequest(req),
    publicOrigin,
    body: req.body,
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

const publicOrigin = resolvePublicOrigin({ fallbackOrigin: `http://localhost:${port}/` });
const mcpUrl = new URL(MCP_PATH, publicOrigin);
const issuerUrl = new URL(publicOrigin);
const oauthStore = new PersistentOAuthStore(OAUTH_STORE_FILE);
const clientTokens = new ClientTokens(OAUTH_STORE_FILE, mcpUrl);
const oauthProvider = new LocalOAuthProvider(mcpUrl, oauthStore, { issuerUrl, authPasscode: AUTH_PASSCODE });
// The SDK's createMcpExpressApp({ host }) with its body parsing kept off forwarded routes: its express.json() (100 kb)
// ran first on every request, so a pasted screenshot sent to /pi-web got 413 before the forwarder saw it. The
// forwarder streams a forwarded request's body through unread; everything else is parsed as before.
const app = express();
app.set("trust proxy", trustProxySetting(MCP_TRUST_PROXY));
const jsonBody = express.json();
const formBody = express.urlencoded({ extended: false });
const unlessForwarded = (parser) => (req, res, next) => (httpForwarder.matches(req) ? next() : parser(req, res, next));
app.use(unlessForwarded(jsonBody));
// DNS rebinding, as the SDK; a local tunnel or proxy arrives with the public origin's name.
if (isLoopbackHost(host)) app.use(hostHeaderValidation(["localhost", "127.0.0.1", "[::1]", publicOrigin.hostname]));

app.use(httpAccessLog);
app.use(sendCors);
app.use(unlessForwarded(formBody));

// Wrong passcodes are limited per client address (see MCP_TRUST_PROXY);
// successful sign-ins do not count.
const passcodeLimit = rateLimit({
  windowMs: PASSCODE_LIMIT_WINDOW_MS,
  limit: PASSCODE_LIMIT_FAILURES,
  skipSuccessfulRequests: true,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: (req, res) => {
    const returnTo = safeAuthorizeReturnTo(req.body?.returnTo ?? "/authorize", issuerUrl);
    renderPasscodePage(res, returnTo, "Too many wrong passcodes. Try again in 15 minutes.", 429);
  },
});

app.post("/oauth-passcode", passcodeLimit, (req, res) => {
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
    `${APP_NAME} ${APP_VERSION}\nMCP endpoint: ${MCP_PATH}\nOAuth: ${authEnabled ? "enabled" : "disabled"}\n`,
  );
});

// The fixed package asset may live under a hidden installation directory.
app.get(HOST_ICON_PATH, (_req, res) => res.sendFile(HOST_ICON_FILE, { dotfiles: "allow" }));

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
      resourceName: HOST_DISPLAY_NAME,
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

app.post(MCP_PATH, authMiddleware, requireMcpToolScope, modernMcpCompat, handleMcpRequest);
app.get(MCP_PATH, authMiddleware, handleMcpRequest);
app.delete(MCP_PATH, authMiddleware, handleMcpRequest);

app.use((req, res) => {
  res.status(404).type("text/plain").send("Not Found");
});

const httpServer = app.listen({ port, host, ipv6Only: false }, () => {
  const displayHost = host.includes(":") ? `[${host}]` : host;
  console.log(`${APP_NAME} listening on http://${displayHost}:${httpServer.address().port}${MCP_PATH}`);
  console.log(`Public MCP URL: ${mcpUrl.href}`);
  console.log(`OAuth ${authEnabled ? `enabled with issuer ${issuerUrl.href}` : "disabled"}`);
  console.log(`HTTP access log: ${MCP_HTTP_LOG_FILE}`);
});
httpForwarder.attach(httpServer);
// Saving gateway_mcp.json applies it; an invalid file keeps the active mounts.
const gatewayMcpConfigWatcher = watchGatewayMcpConfig({
  filePath: gatewayMcpConfig.filePath,
  reload: () => reloadGatewayMcpConfig({ filePath: gatewayMcpConfig.filePath }),
  onReload(result) {
    httpForwarder.setRoutes(result.httpForwards);
    console.log(result.missing
      ? `gateway MCP config ${result.filePath} removed; using the built-in mounts.`
      : `gateway MCP config ${result.filePath} applied.`);
    for (const row of result.health) console.log(formatGatewayMcpHealthLog(row));
  },
  onError(error) {
    console.error(`gateway MCP config not applied: ${error instanceof Error ? error.message : String(error)}`);
  },
});
function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down ${APP_NAME}.`);
  httpForwarder.close();
  gatewayMcpConfigWatcher.close();
  await closeAllGatewaySessions();
  await closeServer(httpServer);
  process.exit(0);
}

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});
