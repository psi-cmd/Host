import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import test from "node:test";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { missingRequirement } from "../testing/requirements.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-remote-test-"));
process.env.HOST_REMOTE_FILE = path.join(dir, "hosts.json");
const { createJsShellMcpServer } = await import("../mcp.mjs");
const { runHostEdit, closeAllHostSessions } = await import("../runtime.mjs");
const { readRemoteHosts, saveRemoteHost } = await import("./remote.mjs");
const source = (text) => text.replaceAll("! @END@", "! <EOF>").replaceAll("!! @END@", "!! <EOF>");

async function startMockRemote({ oauth = false } = {}) {
  const server = createServer(async (req, res) => {
    const target = new URL(req.url || "/", "http://localhost");
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    if (oauth && target.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl], scopes_supported: ["host"]
      }));
      return;
    }
    if (oauth && target.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        issuer: baseUrl, authorization_endpoint: `${baseUrl}/authorize`, token_endpoint: `${baseUrl}/token`,
        registration_endpoint: `${baseUrl}/register`, response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["host"]
      }));
      return;
    }
    if (oauth && req.method === "POST" && target.pathname === "/register") {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({
        client_id: "host-test-client", redirect_uris: data.redirect_uris,
        token_endpoint_auth_method: "none"
      }));
      return;
    }
    if (oauth && target.pathname === "/authorize") {
      const redirect = new URL(target.searchParams.get("redirect_uri"));
      redirect.searchParams.set("code", "test-code");
      redirect.searchParams.set("state", target.searchParams.get("state"));
      res.writeHead(302, { location: redirect.href }).end();
      return;
    }
    if (oauth && target.pathname === "/token") {
      for await (const _ of req) {};
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        access_token: "test-token", token_type: "Bearer", scope: "host"
      }));
      return;
    }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    if (req.headers.authorization !== "Bearer test-token") { res.writeHead(401).end("Unauthorized"); return; }
    const mcp = createJsShellMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void transport.close(); void mcp.close(); });
    try {
      await mcp.connect(transport);
      let body = "";
      for await (const chunk of req) body += chunk;
      await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    } catch (error) { if (!res.headersSent) res.writeHead(500).end(error.message); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}/mcp?scope=host`, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function oauthCliLogin(url) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("scripts/deploy/host-remote-login.mjs"), "add", "host-oauth", "--url", url], {
      cwd: path.resolve("."), env: { ...process.env, HOST_REMOTE_TOKEN: "" }, stdio: ["ignore", "pipe", "pipe"]
    });
    const deadline = setTimeout(() => { child.kill(); reject(new Error("OAuth login CLI did not finish")); }, 12000);
    let output = "", stderr = "", visited = false;
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+\/authorize\?[^\r\n]+\r?\n/.exec(output);
      if (match && !visited) {
        visited = true;
        void fetch(match[0].trim()).catch(reject);
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => { clearTimeout(deadline); resolve({ code, output, stderr }); });
  });
}

function cli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("scripts/deploy/host-remote-login.mjs"), ...args], {
      cwd: path.resolve("."), env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "", stderr = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output, stderr }));
  });
}

test("remote Host login, profile discovery, raw nested bang, persistent remote flow, and traceback", { skip: missingRequirement("git-bash") }, async (t) => {
  const mock = await startMockRemote();
  t.after(async () => {
    await closeAllHostSessions("remote test completed");
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const login = await cli(["add", "host-test", "--url", mock.url, "--token", "test-token"]);
  assert.equal(login.code, 0, login.stderr);
  assert.match(login.output, /Remote Host profiles:/);
  assert.ok(readRemoteHosts()["host-test"]);

  const result = await runHostEdit(source(`
const known = host.profiles.get("host-test");
!! host-test host_apply r
! windows-bash run c
printf 'nested-bang-working'
! @END@
return { cwd: c.stdout, remoteId: host.id };
!! @END@
return { known, r };
`));
  assert.deepEqual(result.value.known.capabilities, ["readme", "host_apply"]);
  assert.equal(result.value.r.value.cwd, "nested-bang-working");
  const id = result.value.r.id;
  const resumed = await runHostEdit(source(`! host-test host_apply r
return host.id;
! @END@
return r.value;`), { id: result.id });
  assert.equal(resumed.value, id);

  await assert.rejects(() => runHostEdit(source(`!! host-test host_apply r
throw new Error("remote-test-failure");
!! @END@
return 1;`), { id: result.id }), (error) => {
    assert.match(error.message, /remote-test-failure/);
    assert.match(error.hostTraceback, /Remote Host host-test/);
    assert.match(error.hostTraceback, /remote-test-failure/);
    return true;
  });

  const readme = await runHostEdit(source(`! host-test readme r
! @END@
return typeof r;`));
  assert.equal(readme.value, "string");

  const nonzero = await runHostEdit(source(`!! host-test host_apply r
! windows-bash run cmd
exit 7
! @END@
return { status: cmd.status, error: cmd.error };
!! @END@
return r.value;`));
  assert.equal(nonzero.value.status, 7);
  assert.equal(nonzero.value.error, null);

  const caught = await runHostEdit(`try { await host.remote.host_apply("host-test", 'throw new Error("handled-remote");'); } catch (error) { return error.code; }`);
  assert.equal(caught.value, "HOST_ERROR");

  const unbound = await runHostEdit(source(`! host-test host_apply
return 123;
! @END@
return true;`));
  assert.equal(unbound.unboundResults[0].value.value, 123);

  saveRemoteHost("host-test-two", { url: mock.url, token: "test-token" });
  const triple = await runHostEdit(source(`!!! host-test host_apply b
!! host-test-two host_apply c
! windows-bash run r
printf 'three-levels'
! @END@
return r.stdout;
!! @END@
return c.value;
!!! @END@
return b.value;`));
  assert.equal(triple.value, "three-levels");

  await assert.rejects(() => runHostEdit(source(`!!! host-test host_apply b
!! host-test-two host_apply c
throw new Error("deep-remote-failure");
!! @END@
return c.value;
!!! @END@
return b.value;`)), (error) => {
    assert.match(error.hostTraceback, /Remote Host host-test /);
    assert.match(error.hostTraceback, /Remote Host host-test-two /);
    assert.match(error.hostTraceback, /deep-remote-failure/);
    return true;
  });
});

test("remote login CLI completes OAuth authorization code login and discovers Host profiles", async (t) => {
  const mock = await startMockRemote({ oauth: true });
  t.after(async () => { await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const login = await oauthCliLogin(mock.url);
  assert.equal(login.code, 0, login.stderr);
  assert.match(login.output, /Logged in: host-oauth/);
  assert.ok(readRemoteHosts()["host-oauth"]);
});
