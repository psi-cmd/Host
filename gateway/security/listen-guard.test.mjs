import assert from "node:assert/strict";
import test from "node:test";
import { isLoopbackHost, unsafeListenReasons } from "./listen-guard.mjs";

test("loopback hosts are recognised in every spelling", () => {
  for (const host of ["127.0.0.1", "127.8.0.1", "localhost", "::1", "[::1]", "::ffff:127.0.0.1"]) assert.ok(isLoopbackHost(host), host);
  for (const host of ["::", "0.0.0.0", "192.168.1.5", "host.example.test", "", "128.0.0.1"]) assert.ok(!isLoopbackHost(host), host);
});

const safe = { host: "127.0.0.1", authEnabled: true, passcode: "", publicOrigin: null, loopbackEnabled: true, loopbackHost: "127.0.0.1" };

test("a loopback gateway with no public origin may start without a passcode", () => {
  assert.deepEqual(unsafeListenReasons(safe), []);
  assert.deepEqual(unsafeListenReasons({ ...safe, authEnabled: false, publicOrigin: "http://localhost:10820/" }), []);
});

test("listening beyond this machine needs a passcode", () => {
  assert.match(unsafeListenReasons({ ...safe, host: "::" }).join("\n"), /HOST=:: .*MCP_AUTH_PASSCODE is empty/);
  assert.deepEqual(unsafeListenReasons({ ...safe, host: "::", passcode: "long-random" }), []);
});

test("a public origin needs a passcode even on a loopback host, as behind a local tunnel", () => {
  assert.match(unsafeListenReasons({ ...safe, publicOrigin: "https://host.example.test/" }).join("\n"), /host\.example\.test.*MCP_AUTH_PASSCODE/);
});

test("authentication may not be turned off on an exposed gateway", () => {
  assert.match(unsafeListenReasons({ ...safe, host: "0.0.0.0", authEnabled: false, passcode: "x" }).join("\n"), /MCP_REQUIRE_AUTH=false/);
});

test("the unauthenticated loopback listener must stay on loopback", () => {
  assert.match(unsafeListenReasons({ ...safe, loopbackHost: "0.0.0.0" }).join("\n"), /MCP_LOOPBACK_HOST=0\.0\.0\.0/);
  assert.deepEqual(unsafeListenReasons({ ...safe, loopbackEnabled: false, loopbackHost: "0.0.0.0" }), []);
});
