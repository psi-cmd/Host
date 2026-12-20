// OAuth2 sign-in: provider settings, the authorization-code + PKCE exchange
// used by login.mjs, refresh, and the saved-account store. Gmail tokens are
// used for IMAP (XOAUTH2); Outlook tokens for Microsoft Graph, which, unlike
// Outlook.com IMAP, does not depend on the mailbox's IMAP setting.
// Refresh tokens are account credentials and live only in the ignored cache.
import * as oidc from "openid-client";
import path from "node:path";
import { HostError } from "#host/errors.mjs";
import { openDocument } from "#host/store.mjs";

export const PROVIDERS = Object.freeze({
  gmail: Object.freeze({
    issuer: "https://accounts.google.com",
    api: "imap",
    // gmail.settings.basic lets the rules sync manage Gmail filters.
    scope: "https://mail.google.com/ https://www.googleapis.com/auth/gmail.settings.basic openid email",
    legacyScope: "https://mail.google.com/ openid email",
    rulesScope: "gmail.settings.basic",
    redirectHost: "127.0.0.1",
    imap: Object.freeze({ host: "imap.gmail.com", port: 993, secure: true }),
    // https://mail.google.com/ also covers SMTP.
    smtp: Object.freeze({ host: "smtp.gmail.com", port: 465, secure: true }),
    clientIdKey: "MAIL_GOOGLE_CLIENT_ID",
    clientSecretKey: "MAIL_GOOGLE_CLIENT_SECRET",
    authParams: Object.freeze({ access_type: "offline", prompt: "consent select_account" }),
  }),
  outlook: Object.freeze({
    issuer: "https://login.microsoftonline.com/consumers/v2.0",
    api: "graph",
    // MailboxSettings.ReadWrite lets the rules sync manage inbox rules.
    scope: "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/MailboxSettings.ReadWrite offline_access openid email",
    // Accounts signed in before sending existed hold only Mail.ReadWrite.
    legacyScope: "https://graph.microsoft.com/Mail.ReadWrite offline_access openid email",
    sendScope: "Mail.Send",
    rulesScope: "MailboxSettings.ReadWrite",
    refreshScope: true,
    redirectHost: "localhost",
    clientIdKey: "MAIL_MICROSOFT_CLIENT_ID",
    clientSecretKey: null,
    authParams: Object.freeze({ prompt: "select_account" }),
  }),
  // Microsoft 365 work or school accounts (e.g. university mail). The tenant
  // may require admin approval before users can grant Mail.ReadWrite.
  m365: Object.freeze({
    api: "graph",
    issuer: "https://login.microsoftonline.com/organizations/v2.0",
    // MailboxSettings.ReadWrite lets the rules sync manage inbox rules.
    scope: "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/MailboxSettings.ReadWrite offline_access openid email",
    // Accounts signed in before sending existed hold only Mail.ReadWrite.
    legacyScope: "https://graph.microsoft.com/Mail.ReadWrite offline_access openid email",
    sendScope: "Mail.Send",
    rulesScope: "MailboxSettings.ReadWrite",
    refreshScope: true,
    redirectHost: "localhost",
    clientIdKey: "MAIL_MICROSOFT_CLIENT_ID",
    clientSecretKey: null,
    authParams: Object.freeze({ prompt: "select_account" }),
  }),
});

const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const EXPIRY_MARGIN_MS = 60_000;

export function providerOf(name) {
  const provider = PROVIDERS[name];
  if (!provider) throw new TypeError(`provider must be one of ${Object.keys(PROVIDERS).join(", ")}.`);
  return provider;
}

export function accountName(value) {
  if (typeof value !== "string" || !ACCOUNT_NAME.test(value))
    throw new TypeError("account name must be 1–32 lowercase letters, digits, '-' or '_'.");
  return value;
}

export function clientFor(providerName, secrets = {}, env = process.env) {
  const provider = providerOf(providerName);
  const pick = (key) => (key ? String(secrets[key] ?? env[key] ?? "").trim() : "");
  const clientId = pick(provider.clientIdKey);
  const clientSecret = pick(provider.clientSecretKey);
  if (!clientId || (provider.clientSecretKey && !clientSecret)) {
    const keys = [provider.clientIdKey, provider.clientSecretKey].filter(Boolean).join(" and ");
    throw new HostError("MAIL_OAUTH_CLIENT_REQUIRED", `Set ${keys} in secrets.env (from your own ${providerName} OAuth app registration).`);
  }
  return { clientId, clientSecret };
}

export function openAccounts(cacheDir) {
  const doc = openDocument(path.join(cacheDir, "accounts.json"), { version: 1, mode: 0o600 });
  const all = () => doc.read()?.accounts || {};
  return Object.freeze({
    all,
    get: (name) => all()[name] || null,
    save(name, account) {
      doc.update((current) => ({ accounts: { ...(current?.accounts || {}), [name]: account } }));
    },
    remove(name) {
      doc.update((current) => {
        const accounts = { ...(current?.accounts || {}) };
        delete accounts[name];
        return { accounts };
      });
    },
  });
}

// Discovery handles tenant-specific Microsoft issuers. Reuse the configuration
// across capability loads, but keep test transports out of the process cache.
const configs = new Map();
function configuration(name, client, fetchImpl) {
  const provider = providerOf(name);
  const previous = configs.get(name);
  if (fetchImpl === fetch && previous?.id === client.clientId && previous.secret === client.clientSecret)
    return previous.pending;
  const pending = oidc.discovery(new URL(provider.issuer), client.clientId, undefined,
    client.clientSecret ? oidc.ClientSecretPost(client.clientSecret) : oidc.None(), {
      async [oidc.customFetch](url, options) {
        for (let attempt = 1; ; attempt++) {
          try {
            return await fetchImpl(url, options);
          } catch (cause) {
            if (attempt >= 3 || options.signal?.aborted)
              throw new HostError("MAIL_OAUTH_NETWORK", name + " OAuth request failed: " + cause.message, { cause });
            await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
          }
        }
      },
    });
  if (fetchImpl === fetch) {
    configs.set(name, { id: client.clientId, secret: client.clientSecret, pending });
    pending.catch(() => { if (configs.get(name)?.pending === pending) configs.delete(name); });
  }
  return pending;
}

function oauthError(name, cause) {
  if (cause instanceof HostError) return cause;
  if (cause.cause instanceof HostError) return cause.cause;
  const code = cause.error === "invalid_grant" ? "MAIL_OAUTH_RELOGIN_REQUIRED" : "MAIL_OAUTH_TOKEN_FAILED";
  return new HostError(code, name + " OAuth failed: " + (cause.error_description || cause.error || cause.message), {
    details: { status: cause.status, error: cause.error || null },
  });
}

export async function authorizationRequest(name, client, { redirectUri, loginHint, fetchImpl = fetch }) {
  const provider = providerOf(name);
  try {
    const config = await configuration(name, client, fetchImpl);
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: new URL(redirectUri).href, scope: provider.scope, state,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
      ...provider.authParams, ...(loginHint ? { login_hint: loginHint } : {}),
    });
    return { url: url.href, verifier, state, config };
  } catch (cause) {
    throw oauthError(name, cause);
  }
}

export async function exchangeCode(providerName, request, callback) {
  let data;
  try {
    data = await oidc.authorizationCodeGrant(request.config, callback, {
      expectedState: request.state, pkceCodeVerifier: request.verifier,
    });
  } catch (cause) {
    throw oauthError(providerName, cause);
  }
  if (!data.refresh_token)
    throw new HostError("MAIL_OAUTH_TOKEN_FAILED", `${providerName} returned no refresh token; remove the app's access from the account and sign in again.`);
  const scope = mailGrant(providerName, data.scope ?? providerOf(providerName).scope);
  const claims = data.claims();
  return {
    scope,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: Number(data.expires_in) || 3600,
    email: claims?.email || claims?.preferred_username || null,
  };
}

function mailGrant(providerName, scope) {
  // Google's consent page lets the user untick a permission; the token then
  // lacks mail access and IMAP fails with an opaque error.
  const mailScope = providerOf(providerName).scope.split(" ")[0];
  // Microsoft reports Graph scopes without the resource prefix.
  const shortScope = mailScope.slice(mailScope.lastIndexOf("/") + 1);
  const granted = scope.split(/\s+/);
  if (!granted.includes(mailScope) && !(shortScope && granted.some((s) => s.toLowerCase() === shortScope.toLowerCase())))
    throw new HostError("MAIL_OAUTH_SCOPE_MISSING", `The sign-in did not grant mail access (${mailScope}); sign in again and keep the mail permission ticked.`, {
      details: { granted: scope },
    });
  return scope;
}

/** Old accounts without a recorded grant keep their original permission set. */
export function grantedScope(account) {
  const provider = providerOf(account.provider);
  return account.scope ?? provider.legacyScope ?? provider.scope;
}

const holds = (account, wanted) => grantedScope(account).split(" ").some((s) => s.slice(s.lastIndexOf("/") + 1).toLowerCase() === wanted.toLowerCase());

/** Whether a saved account's sign-in allows sending. */
export function canSend(account) {
  const { sendScope } = providerOf(account.provider);
  return !sendScope || holds(account, sendScope);
}

/** Whether a saved account's sign-in allows managing server-side filters or rules. */
export function canManageRules(account) {
  const { rulesScope } = providerOf(account.provider);
  return Boolean(rulesScope) && holds(account, rulesScope);
}

/**
 * Returns a function that yields a current access token for one saved account,
 * refreshing it when expired and persisting a rotated refresh token.
 */
export function accessTokenSource({ name, accounts, client, fetchImpl = fetch, now = Date.now }) {
  let cached = null;
  let grant;
  return Object.freeze({
    get grant() { return grant; },
    async get() {
      if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > now()) return cached.token;
      const account = accounts.get(name);
      if (!account?.refreshToken) throw new HostError("MAIL_OAUTH_RELOGIN_REQUIRED", `Account ${name} has no saved sign-in; run the login CLI.`);
      const provider = providerOf(account.provider);
      let data;
      try {
        const config = await configuration(account.provider, client, fetchImpl);
        data = await oidc.refreshTokenGrant(config, account.refreshToken,
          provider.refreshScope ? { scope: grantedScope(account) } : undefined);
      } catch (cause) {
        throw oauthError(account.provider, cause);
      }
      const refreshToken = data.refresh_token ?? account.refreshToken;
      const scope = data.scope ?? grantedScope(account);
      grant = { provider: account.provider, scope };
      if (refreshToken !== account.refreshToken || scope !== grantedScope(account))
        accounts.save(name, { ...account, scope, refreshToken, updatedAt: new Date(now()).toISOString() });
      mailGrant(account.provider, scope);
      cached = { token: data.access_token, expiresAt: now() + (Number(data.expires_in) || 3600) * 1000 };
      return cached.token;
    },
    invalidate() { cached = null; },
  });
}
