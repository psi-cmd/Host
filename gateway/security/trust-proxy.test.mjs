import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { CLOUDFLARE_PROXY_CIDRS, trustProxySetting } from "./trust-proxy.mjs";

function clientIp(setting, peer, forwardedFor) {
  const app = express();
  app.set("trust proxy", trustProxySetting(setting));
  const req = Object.create(app.request);
  req.app = app;
  req.headers = forwardedFor ? { "x-forwarded-for": forwardedFor } : {};
  req.socket = { remoteAddress: peer };
  req.connection = req.socket;
  return req.ip;
}

test("no setting trusts no proxy: the connecting address is the client", () => {
  assert.equal(trustProxySetting(""), false);
  assert.equal(trustProxySetting(undefined), false);
  assert.equal(clientIp("", "127.0.0.1", "203.0.113.9"), "127.0.0.1");
});

test("loopback covers a local tunnel or reverse proxy", () => {
  assert.equal(clientIp("loopback", "127.0.0.1", "203.0.113.9"), "203.0.113.9");
  // A remote peer cannot claim another address.
  assert.equal(clientIp("loopback", "198.51.100.7", "203.0.113.9"), "198.51.100.7");
});

test("cloudflare expands to Cloudflare's ranges and combines with others", () => {
  const setting = trustProxySetting("cloudflare, loopback");
  assert.deepEqual(setting, [...CLOUDFLARE_PROXY_CIDRS, "loopback"]);
  assert.equal(clientIp("cloudflare", "162.158.137.85", "203.0.113.9"), "203.0.113.9");
  assert.equal(clientIp("cloudflare", "198.51.100.7", "203.0.113.9"), "198.51.100.7");
});

test("an invalid entry fails at startup", () => {
  assert.throws(() => trustProxySetting("not-an-address"), /MCP_TRUST_PROXY/);
});
