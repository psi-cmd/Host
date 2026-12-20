// Chooses the account one capability instance works on: an OAuth account saved
// by login.mjs, or the password account from secrets.env (named "imap").
import { HostError } from "#host/errors.mjs";
import { PROVIDERS, accessTokenSource, canManageRules, canSend, clientFor, openAccounts } from "./oauth.mjs";
import { passwordConnection } from "./runtime.mjs";

function oauthConnection(name, saved, { accounts, secrets, env, fetchImpl, now }) {
  const provider = PROVIDERS[saved.provider];
  if (!provider) throw new HostError("MAIL_ACCOUNT_INVALID", `Saved account ${name} has unknown provider ${saved.provider}.`);
  if ((saved.api || "imap") !== provider.api)
    throw new HostError("MAIL_OAUTH_RELOGIN_REQUIRED", `Account ${name} was signed in for ${saved.api || "imap"}; ${saved.provider} now uses ${provider.api}. Run npm run mail:login -- ${saved.provider} ${name} again.`);
  let source = null;
  return {
    account: name,
    provider: saved.provider,
    api: provider.api,
    ...(provider.imap || {}),
    smtp: provider.smtp || null,
    get canSend() { return canSend(source?.grant ?? saved); },
    get canManageRules() { return canManageRules(source?.grant ?? saved); },
    user: saved.user,
    async credentials() {
      source ??= accessTokenSource({ name, accounts, client: clientFor(saved.provider, secrets, env), fetchImpl, now });
      return { accessToken: await source.get() };
    },
    invalidate() { source?.invalidate(); },
  };
}

export function selectConnection({ account, secrets = {}, env = process.env, cacheDir, fetchImpl = fetch, now = Date.now } = {}) {
  const accounts = openAccounts(cacheDir);
  const saved = accounts.all();
  const password = passwordConnection(secrets, env);
  const names = [...Object.keys(saved).sort(), ...(password ? ["imap"] : [])];
  let name = account;
  if (name === undefined || name === null) {
    if (names.length > 1)
      throw new HostError("MAIL_ACCOUNT_REQUIRED", `Several mail accounts are set up; load with { account } set to one of: ${names.join(", ")}.`, { details: { accounts: names } });
    name = names[0];
  }
  if (name === undefined) return { connection: null, accountNames: names };
  if (name === "imap" && password) return { connection: password, accountNames: names };
  if (!saved[name])
    throw new HostError("MAIL_ACCOUNT_UNKNOWN", `No mail account named ${JSON.stringify(name)}; known: ${names.join(", ") || "none"}.`, { details: { accounts: names } });
  return { connection: oauthConnection(name, saved[name], { accounts, secrets, env, fetchImpl, now }), accountNames: names };
}
