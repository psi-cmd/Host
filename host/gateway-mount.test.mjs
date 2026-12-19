import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { parseGatewayMcpConfig } from "../gateway/mcp/config.mjs";
import { HOST_LINK_DEFAULT_PORT, hostGatewayMount, hostLinkPort } from "./gateway-mount.mjs";
import { OPERATOR_ROOT } from "../shared/operator-root.mjs";

test("hostLinkPort defaults to 8792 and rejects a non-port value", () => {
  assert.equal(hostLinkPort({}), HOST_LINK_DEFAULT_PORT);
  assert.equal(hostLinkPort({ HOST_LINK_HTTP_PORT: " 9900 " }), 9900);
  assert.throws(() => hostLinkPort({ HOST_LINK_HTTP_PORT: "0" }), /TCP port/);
});

test("the Host mount states the sidecar port once for both the forward and the child", () => {
  const mount = hostGatewayMount({ env: { HOST_LINK_HTTP_PORT: "9900" } });
  const config = parseGatewayMcpConfig({ sources: [] }, { defaults: mount });
  assert.deepEqual(config.sources.map((source) => source.scope), ["host"]);
  assert.equal(config.sources[0].upstream.env.HOST_LINK_HTTP_PORT, "9900");
  assert.equal(config.sources[0].upstream.env.HOST_HOME, OPERATOR_ROOT);
  assert.equal(config.sources[0].upstream.env.HOST_GATEWAY_URL, "http://127.0.0.1:10820");
  assert.equal(config.sources[0].upstream.env.HOST_LOCAL_TOKEN_FILE, path.join(OPERATOR_ROOT, "data", "local-token"));
  assert.equal(config.httpForwards[0].path, "/host-link");
  assert.match(config.httpForwards[0].upstream, /:9900\/?$/);
});
