import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { InvalidGrantError, InvalidRequestError, InvalidTokenError, UnsupportedGrantTypeError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  AUTH_COOKIE_NAME,
  AUTH_PASSCODE,
  normalizeScopeList,
  NON_EXPIRING_TOKEN_EXPIRES_AT,
} from "../../config.mjs";

export class PersistentOAuthStore {
  constructor(file) {
    this.file = path.resolve(file);
    this.data = { clients: {}, tokens: {} };
    this.writeQueue = Promise.resolve();
    this.ready = this.load();
  }

  async load() {
    try {
      const text = await fs.readFile(this.file, "utf8");
      const parsed = JSON.parse(text);
      this.data = {
        clients: parsed && typeof parsed.clients === "object" && !Array.isArray(parsed.clients) ? parsed.clients : {},
        tokens: parsed && typeof parsed.tokens === "object" && !Array.isArray(parsed.tokens) ? parsed.tokens : {},
      };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await this.save();
    }
  }

  async save() {
    this.writeQueue = this.writeQueue.then(
      () => this.writeNow(),
      () => this.writeNow(),
    );
    return this.writeQueue;
  }

  async writeNow() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tempFile = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tempFile, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
    await fs.rename(tempFile, this.file);
  }

  async getClient(clientId) {
    await this.ready;
    return this.data.clients[clientId];
  }

  async registerClient(client) {
    await this.ready;
    this.data.clients[client.client_id] = client;
    await this.save();
    return client;
  }

  async getToken(token) {
    await this.ready;
    return this.data.tokens[token];
  }

  async setToken(token, tokenData) {
    await this.ready;
    this.data.tokens[token] = tokenData;
    await this.save();
  }

  async deleteToken(token) {
    await this.ready;
    delete this.data.tokens[token];
    await this.save();
  }
}

class PersistentOAuthClientsStore {
  constructor(store) {
    this.store = store;
  }

  async getClient(clientId) {
    return this.store.getClient(clientId);
  }

  async registerClient(client) {
    return this.store.registerClient(client);
  }
}

function scopesFromResource(resource) {
  if (!resource) return [];
  return normalizeScopeList(resource.searchParams.getAll("scope"));
}

export class LocalOAuthProvider {
  constructor(resourceServerUrl, store, { issuerUrl, authPasscode = AUTH_PASSCODE } = {}) {
    this.resourceServerUrl = resourceUrlFromServerUrl(resourceServerUrl);
    this.issuerUrl = issuerUrl ?? new URL(resourceServerUrl.href);
    this.authPasscode = authPasscode;
    this.store = store;
    this.clientsStore = new PersistentOAuthClientsStore(store);
    this.codes = new Map();
  }

  assertAllowedResource(resource) {
    if (!resource) return;
    if (!checkResourceAllowed({ requestedResource: resource, configuredResource: this.resourceServerUrl })) {
      throw new InvalidRequestError(`Invalid OAuth resource: ${resource}`);
    }
  }

  async authorize(client, params, res) {
    this.assertAllowedResource(params.resource);

    const req = res.req;
    if (this.authPasscode && !hasValidPasscodeSession(req, this.authPasscode)) {
      return renderPasscodePage(res, safeAuthorizeReturnTo(req?.originalUrl ?? "/authorize", this.issuerUrl));
    }

    const code = crypto.randomUUID();
    this.codes.set(code, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      resource: params.resource?.href ?? this.resourceServerUrl.href,
      scopes: params.scopes?.length ? normalizeScopeList(params.scopes) : scopesFromResource(params.resource),
    });

    const targetUrl = new URL(params.redirectUri);
    targetUrl.searchParams.set("code", code);
    if (params.state !== undefined) targetUrl.searchParams.set("state", params.state);
    res.redirect(302, targetUrl.href);
  }

  async challengeForAuthorizationCode(client, authorizationCode) {
    const codeData = this.codes.get(authorizationCode);
    if (!codeData || codeData.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid authorization code.");
    }
    return codeData.codeChallenge;
  }

  async exchangeAuthorizationCode(client, authorizationCode, _codeVerifier, redirectUri, resource) {
    const codeData = this.codes.get(authorizationCode);
    if (!codeData || codeData.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid authorization code.");
    }
    if (redirectUri && redirectUri !== codeData.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request.");
    }
    if (resource) this.assertAllowedResource(resource);

    this.codes.delete(authorizationCode);
    const token = crypto.randomUUID();
    await this.store.setToken(token, {
      clientId: client.client_id,
      resource: codeData.resource,
      scopes: codeData.scopes,
      issuedAt: Math.floor(Date.now() / 1000),
    });

    return {
      access_token: token,
      token_type: "bearer",
      scope: codeData.scopes.join(" "),
    };
  }

  async exchangeRefreshToken() {
    throw new UnsupportedGrantTypeError("Refresh tokens are not supported by this local OAuth provider.");
  }

  async verifyAccessToken(token) {
    const tokenData = await this.store.getToken(token);
    if (!tokenData) throw new InvalidTokenError("Invalid access token.");

    try {
      this.assertAllowedResource(tokenData.resource);
    } catch {
      throw new InvalidTokenError("Access token resource is not allowed.");
    }
    return {
      token,
      clientId: tokenData.clientId,
      scopes: tokenData.scopes,
      expiresAt: NON_EXPIRING_TOKEN_EXPIRES_AT,
      resource: tokenData.resource,
    };
  }

  async revokeToken(_client, request) {
    await this.store.deleteToken(request.token);
  }
}

function parseCookies(cookieHeader = "") {
  return Object.fromEntries(
    cookieHeader
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        if (index === -1) return [part, ""];
        return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
      }),
  );
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function passcodeCookieValue(authPasscode = AUTH_PASSCODE) {
  return crypto.createHmac("sha256", authPasscode).update("mcp-oauth-authorized").digest("base64url");
}

export function hasValidPasscodeSession(req, authPasscode = AUTH_PASSCODE, cookieName = AUTH_COOKIE_NAME) {
  if (!authPasscode) return true;
  const cookies = parseCookies(req?.headers?.cookie ?? "");
  return cookies[cookieName] === passcodeCookieValue(authPasscode);
}

export function safeAuthorizeReturnTo(returnTo, issuerUrl) {
  try {
    const url = new URL(returnTo, issuerUrl.href);
    if (url.origin !== issuerUrl.origin) return "/authorize";
    if (url.pathname !== "/authorize") return "/authorize";
    return `${url.pathname}${url.search}`;
  } catch {
    return "/authorize";
  }
}

export function renderPasscodePage(res, returnTo, error = "", status = error ? 401 : 200) {
  res.status(status).type("html").send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Authorize MCP App</title>
    <style>
      :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
      body { max-width: 420px; margin: 80px auto; padding: 0 16px; }
      input, button { width: 100%; font-size: 16px; padding: 10px; margin-top: 12px; box-sizing: border-box; }
      .error { color: #b00020; }
    </style>
  </head>
  <body>
    <h1>Authorize MCP App</h1>
    <p>Enter the private passcode to connect this MCP server.</p>
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
    <form method="post" action="/oauth-passcode">
      <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}" />
      <input name="passcode" type="password" autocomplete="current-password" autofocus />
      <button type="submit">Authorize</button>
    </form>
  </body>
</html>`);
}
