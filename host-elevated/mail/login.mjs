// One-time browser sign-in for a mail account, outside Host's agent interface:
//   node host-elevated/mail/login.mjs <gmail|outlook|m365> <account-name> [address-hint]
// Opens the provider's sign-in page, receives the code on a loopback redirect,
// checks IMAP with the new token, and saves the refresh token in the ignored
// Host cache (.cache/host-elevated/mail/accounts.json).
import { execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ImapFlow } from "imapflow";
import { readLocalSecrets } from "../../load-secrets.mjs";
import { GRAPH_ROOT } from "./graph-client.mjs";
import { PROVIDERS, accountName, authorizationRequest, clientFor, exchangeCode, openAccounts } from "./oauth.mjs";

const TIMEOUT_MS = 5 * 60_000;

function cacheDir() {
  const root = process.env.HOST_ELEVATED_CACHE_DIR
    ? path.resolve(process.env.HOST_ELEVATED_CACHE_DIR)
    : fileURLToPath(new URL("../../.cache/host-elevated/", import.meta.url));
  return path.join(root, "mail");
}

function openBrowser(url) {
  if (process.platform === "win32") execFile("rundll32", ["url.dll,FileProtocolHandler", url], () => {});
  else execFile(process.platform === "darwin" ? "open" : "xdg-open", [url], () => {});
}

function page(res, status, text) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><meta charset="utf-8"><title>Mail sign-in</title><p style="font:16px system-ui;margin:3em">${text}</p>`);
}

// Resolves with the authorization code delivered to the loopback redirect.
function waitForCode(server, state) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for the browser sign-in.")), TIMEOUT_MS);
    server.on("request", (req, res) => {
      const query = new URL(req.url, "http://localhost").searchParams;
      if (!query.has("code") && !query.has("error")) return page(res, 404, "Not found.");
      if (query.get("state") !== state) return page(res, 400, "State mismatch; ignored.");
      clearTimeout(timer);
      if (query.has("error")) {
        page(res, 400, "Sign-in was not completed. You can close this tab.");
        reject(new Error(`Sign-in failed: ${query.get("error")} ${query.get("error_description") || ""}`.trim()));
      } else {
        page(res, 200, "Signed in. You can close this tab and return to the terminal.");
        resolve(query.get("code"));
      }
    });
  });
}

async function checkImap(provider, user, accessToken) {
  const imap = new ImapFlow({ ...provider.imap, auth: { user, accessToken }, logger: false });
  try {
    await imap.connect();
  } catch (cause) {
    const detail = [cause?.serverResponseCode, cause?.responseText].filter(Boolean).join(" ");
    throw new Error(`IMAP check for ${user} failed: ${cause?.message || cause}${detail ? ` (${detail})` : ""}`, { cause });
  }
  await imap.logout();
}

async function checkGraph(user, accessToken) {
  const response = await fetch(`${GRAPH_ROOT}/me/mailFolders/inbox?$select=id`, {
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(`Microsoft Graph check for ${user} failed: ${response.status} ${body?.error?.code || ""} ${body?.error?.message || ""}`.trim());
  }
}

async function main([providerName, rawName, hint]) {
  if (!PROVIDERS[providerName] || !rawName) {
    console.error("Usage: node host-elevated/mail/login.mjs <gmail|outlook|m365> <account-name> [address-hint]");
    return 1;
  }
  const name = accountName(rawName);
  const provider = PROVIDERS[providerName];
  const client = clientFor(providerName, readLocalSecrets().secrets);
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, provider.redirectHost, resolve));
  try {
    const redirectUri = `http://${provider.redirectHost}:${server.address().port}`;
    const request = authorizationRequest(providerName, { clientId: client.clientId, redirectUri, loginHint: hint });
    console.log(`Opening the ${providerName} sign-in page. If no browser opens, visit:\n\n${request.url}\n`);
    openBrowser(request.url);
    const code = await waitForCode(server, request.state);
    const tokens = await exchangeCode(providerName, client, { code, verifier: request.verifier, redirectUri });
    const user = tokens.email || hint;
    if (!user) throw new Error("The provider did not return the account address; rerun with it as the third argument.");
    if (provider.api === "graph") await checkGraph(user, tokens.accessToken);
    else await checkImap(provider, user, tokens.accessToken);
    openAccounts(cacheDir()).save(name, {
      provider: providerName, api: provider.api, user, scope: provider.scope, refreshToken: tokens.refreshToken, updatedAt: new Date().toISOString(),
    });
    console.log(`Account "${name}" (${user}) signed in and ${provider.api === "graph" ? "Microsoft Graph" : "IMAP"} checked. Load it with host.elevated.load("mail", { account: "${name}" }).`);
    return 0;
  } finally {
    server.close();
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
  console.error(error?.message || error);
  process.exitCode = 1;
});
