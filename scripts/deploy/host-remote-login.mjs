#!/usr/bin/env node
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readRemoteHosts, removeRemoteHost, saveRemoteHost } from "../../host/profiles/remote.mjs";

const usage = `Usage:
  npm run host:remote -- add <host-profile> --url <remote-mcp-url> [--token <bearer-token>]
  npm run host:remote -- list
  npm run host:remote -- remove <host-profile>

Use --token - to read a bearer token from stdin.
Without --token or HOST_REMOTE_TOKEN, add uses interactive OAuth login via a temporary localhost callback.`;

function argumentsOf(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!flag.startsWith("--") || !args[i + 1]) throw new Error(`Invalid option ${flag}\n${usage}`);
    options[flag.slice(2)] = args[++i];
  }
  return options;
}

async function loginOAuth(url) {
  const state = crypto.randomBytes(16).toString("hex");
  let resolveRedirect;
  let rejectRedirect;
  const callback = new Promise((resolve, reject) => { resolveRedirect = resolve; rejectRedirect = reject; });
  const server = http.createServer((req, res) => {
    const query = new URL(req.url || "/", "http://127.0.0.1");
    if (query.pathname !== "/callback" || query.searchParams.get("state") !== state) {
      res.writeHead(400).end("Invalid OAuth callback");
      return;
    }
    if (query.searchParams.has("error")) {
      res.writeHead(400).end("OAuth authorization failed");
      rejectRedirect(new Error(query.searchParams.get("error")));
      return;
    }
    const code = query.searchParams.get("code");
    if (!code) { res.writeHead(400).end("Missing OAuth code"); return; }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("Host Remote login complete. You may close this tab.");
    resolveRedirect(code);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const redirectUrl = `http://127.0.0.1:${server.address().port}/callback`;
  let clientInformation, tokens, codeVerifier;
  const provider = {
    get redirectUrl() { return redirectUrl; },
    get clientMetadata() {
      return {
        client_name: "Host Remote CLI",
        redirect_uris: [redirectUrl],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      };
    },
    state: () => state,
    clientInformation: () => clientInformation,
    saveClientInformation: (value) => { clientInformation = value; },
    tokens: () => tokens,
    saveTokens: (value) => { tokens = value; },
    saveCodeVerifier: (value) => { codeVerifier = value; },
    codeVerifier: () => codeVerifier,
    redirectToAuthorization: (authorizationUrl) => {
      console.log(`Open this URL to authorize the remote Host:\n${authorizationUrl.href}\n`);
    },
  };
  try {
    const status = await auth(provider, { serverUrl: new URL(url) });
    if (status === "REDIRECT") {
      const code = await callback;
      const completed = await auth(provider, { serverUrl: new URL(url), authorizationCode: code });
      if (completed !== "AUTHORIZED") throw new Error(`Unexpected OAuth completion status ${completed}`);
    } else if (status !== "AUTHORIZED") {
      throw new Error(`Unexpected OAuth status ${status}`);
    }
    if (!tokens?.access_token) throw new Error("OAuth did not return an access token");
    return tokens.access_token;
  } finally {
    server.close();
  }
}

function unwrap(result, tool) {
  const text = (result.content || []).filter((item) => item.type === "text").map((item) => item.text).join("\n");
  if (result.isError) throw new Error(`${tool} failed: ${text}`);
  return tool === "README_FIRST" ? text : JSON.parse(text);
}

async function inspectHost(url, token) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "host-remote-login", version: "0.1.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((item) => item.name);
    if (!tools.includes("README_FIRST") || !tools.includes("host_apply")) throw new Error("The endpoint does not expose Host README_FIRST + host_apply");
    const readme = unwrap(await client.callTool({ name: "README_FIRST", arguments: {} }), "README_FIRST");
    const id = /Host flow id:\s*([a-zA-Z0-9_-]+)/.exec(readme)?.[1];
    if (!id) throw new Error("Remote README_FIRST did not provide a flow id");
    const args = { id, edit: "return host.profiles.list();" };
    const payload = unwrap(await client.callTool({ name: "host_apply", arguments: args }), "host_apply");
    return payload.value;
  } finally {
    await client.close().catch(() => {});
  }
}

async function main(argv) {
  const [command, name, ...rest] = argv;
  if (command === "list") {
    for (const [on, spec] of Object.entries(readRemoteHosts())) console.log(`${on}\t${spec.url}`);
    return;
  }
  if (command === "remove" && name) {
    console.log(removeRemoteHost(name) ? `Removed ${name}` : `Not found: ${name}`);
    return;
  }
  if (command !== "add" || !name) throw new Error(usage);
  const options = argumentsOf(rest);
  if (!options.url) throw new Error(`Missing --url\n${usage}`);
  const token = options.token === "-" ? readFileSync(0, "utf8").trim()
    : options.token || process.env.HOST_REMOTE_TOKEN || await loginOAuth(options.url);
  if (!token || /\s/.test(token)) throw new Error("Expected one non-empty bearer token.");
  const profiles = await inspectHost(options.url, token);
  const saved = saveRemoteHost(name, { url: options.url, token });
  console.log(`Logged in: ${saved.on} -> ${saved.url}`);
  console.log("Remote Host profiles:");
  console.log(JSON.stringify(profiles, null, 2));
}

main(process.argv.slice(2)).catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
