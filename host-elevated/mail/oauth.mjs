// OAuth2 sign-in: provider settings, the authorization-code + PKCE exchange
// used by login.mjs, refresh, and the saved-account store. Gmail tokens are
// used for IMAP (XOAUTH2); Outlook tokens for Microsoft Graph, which, unlike
// Outlook.com IMAP, does not depend on the mailbox's IMAP setting.
// Refresh tokens are account credentials and live only in the ignored cache.
import crypto from "node:crypto";
import path from "node:path";
import { HostError } from "../../host/errors.mjs";
import { openDocument } from "../../host/store.mjs";

export const PROVIDERS = Object.freeze({
  gmail: Object.freeze({
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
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
    authUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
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
    authUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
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

function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Build the browser sign-in URL. Returns the PKCE verifier and state to check. */
export function authorizationRequest(providerName, { clientId, redirectUri, loginHint, random = crypto.randomBytes }) {
  const provider = providerOf(providerName);
  const verifier = base64url(random(32));
  const state = base64url(random(16));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  const url = new URL(provider.authUrl);
  const params = {
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: provider.scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...provider.authParams,
    ...(loginHint ? { login_hint: loginHint } : {}),
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return { url: url.toString(), verifier, state };
}

const TOKEN_ATTEMPTS = 3;

async function tokenRequest(providerName, client, fields, fetchImpl) {
  const provider = providerOf(providerName);
  const body = new URLSearchParams({
    client_id: client.clientId,
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    ...fields,
  });
  let response;
  // Token endpoints occasionally drop a connection ("fetch failed"); the
  // request is safe to repeat.
  for (let attempt = 1; ; attempt += 1) {
    try {
      response = await fetchImpl(provider.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body,
      });
      break;
    } catch (cause) {
      if (attempt < TOKEN_ATTEMPTS) { await new Promise((resolve) => setTimeout(resolve, 500 * attempt)); continue; }
      throw new HostError("MAIL_OAUTH_NETWORK", `Token request to ${providerName} failed: ${cause?.message || cause}`, { cause });
    }
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const code = data.error === "invalid_grant" ? "MAIL_OAUTH_RELOGIN_REQUIRED" : "MAIL_OAUTH_TOKEN_FAILED";
    throw new HostError(code, `${providerName} token request failed: ${data.error || response.status} ${data.error_description || ""}`.trim(), {
      details: { status: response.status, error: data.error || null },
    });
  }
  return data;
}

// The ID token arrives directly from the token endpoint over TLS, so its
// claims are read without signature verification, only to learn the address.
export function emailFromIdToken(idToken) {
  if (typeof idToken !== "string") return null;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
    return claims.email || claims.preferred_username || null;
  } catch {
    return null;
  }
}

export async function exchangeCode(providerName, client, { code, verifier, redirectUri, fetchImpl = fetch }) {
  const data = await tokenRequest(providerName, client, {
    grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri,
  }, fetchImpl);
  if (!data.refresh_token)
    throw new HostError("MAIL_OAUTH_TOKEN_FAILED", `${providerName} returned no refresh token; remove the app's access from the account and sign in again.`);
  // Google's consent page lets the user untick a permission; the token then
  // lacks mail access and IMAP fails with an opaque error.
  const mailScope = providerOf(providerName).scope.split(" ")[0];
  // Microsoft reports Graph scopes without the resource prefix.
  const shortScope = mailScope.slice(mailScope.lastIndexOf("/") + 1);
  const granted = typeof data.scope === "string" ? data.scope.split(" ") : null;
  if (granted && !granted.includes(mailScope) && !(shortScope && granted.some((s) => s.toLowerCase() === shortScope.toLowerCase())))
    throw new HostError("MAIL_OAUTH_SCOPE_MISSING", `The sign-in did not grant mail access (${mailScope}); sign in again and keep the mail permission ticked.`, {
      details: { granted: data.scope },
    });
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: Number(data.expires_in) || 3600,
    email: emailFromIdToken(data.id_token),
  };
}

/** The scope a saved account was signed in with (login.mjs records it). */
export function grantedScope(account) {
  const provider = providerOf(account.provider);
  return account.scope || provider.legacyScope || provider.scope;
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
  return Object.freeze({
    async get() {
      if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > now()) return cached.token;
      const account = accounts.get(name);
      if (!account?.refreshToken) throw new HostError("MAIL_OAUTH_RELOGIN_REQUIRED", `Account ${name} has no saved sign-in; run the login CLI.`);
      const provider = providerOf(account.provider);
      const data = await tokenRequest(account.provider, client, {
        grant_type: "refresh_token", refresh_token: account.refreshToken,
        ...(provider.refreshScope ? { scope: grantedScope(account) } : {}),
      }, fetchImpl);
      if (data.refresh_token && data.refresh_token !== account.refreshToken)
        accounts.save(name, { ...account, refreshToken: data.refresh_token, updatedAt: new Date(now()).toISOString() });
      cached = { token: data.access_token, expiresAt: now() + (Number(data.expires_in) || 3600) * 1000 };
      return cached.token;
    },
    invalidate() { cached = null; },
  });
}
