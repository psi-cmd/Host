import assert from "node:assert/strict";
import test from "node:test";
import { cookieHeaderForUrl, extractBrowserSecrets, upsertEnvText } from "./export-browser-secrets.mjs";

const cookies = [
  { name: "SAPISID", value: "yt", domain: ".youtube.com", path: "/", secure: true, expires: -1 },
  { name: "PREF", value: "p", domain: ".youtube.com", path: "/", secure: true, expires: -1 },
  { name: "SESSDATA", value: "sess", domain: ".bilibili.com", path: "/", secure: true, expires: -1 },
  { name: "bili_jct", value: "csrf", domain: ".bilibili.com", path: "/", secure: true, expires: -1 },
  { name: "other", value: "x", domain: ".example.com", path: "/", secure: false, expires: -1 },
];

test("cookieHeaderForUrl applies domain/path rules", () => {
  assert.equal(cookieHeaderForUrl(cookies, "https://www.youtube.com/youtubei/v1/player"), "SAPISID=yt; PREF=p");
  assert.equal(cookieHeaderForUrl(cookies, "https://api.bilibili.com/x/web-interface/nav"), "SESSDATA=sess; bili_jct=csrf");
});

test("extractBrowserSecrets exports only authenticated platform credentials", () => {
  const result = extractBrowserSecrets(cookies);
  assert.equal(result.found.youtube, true);
  assert.equal(result.found.bilibili, true);
  assert.match(result.updates.YOUTUBE_COOKIE, /SAPISID=yt/);
  assert.equal(result.updates.BILIBILI_SESSDATA, "sess");
  assert.equal(result.updates.BILIBILI_BILI_JCT, "csrf");
  assert.match(result.updates.BILIBILI_COOKIE, /SESSDATA=sess/);
});

test("active Chrome export can detect YouTube without overwriting the long-lived YouTube secret", () => {
  const result = extractBrowserSecrets(cookies, { includeYoutube: false, includeBilibili: true });
  assert.equal(result.found.youtube, true);
  assert.equal(result.found.bilibili, true);
  assert.equal(Object.hasOwn(result.updates, "YOUTUBE_COOKIE"), false);
  assert.equal(result.updates.BILIBILI_SESSDATA, "sess");
});

test("upsertEnvText preserves unrelated secrets and comments", () => {
  const original = "# keep\nMCP_AUTH_PASSCODE=abc\nYOUTUBE_COOKIE=old\n";
  const next = upsertEnvText(original, { YOUTUBE_COOKIE: "new", BILIBILI_SESSDATA: "sess" });
  assert.match(next, /^# keep/m);
  assert.match(next, /^MCP_AUTH_PASSCODE=abc$/m);
  assert.match(next, /^YOUTUBE_COOKIE="new"$/m);
  assert.match(next, /^BILIBILI_SESSDATA="sess"$/m);
});
