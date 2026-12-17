import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import create, { annotateAccess, classifyArticleGate } from "./create.mjs";

test("classifyArticleGate recognizes bot checks", () => {
  assert.equal(classifyArticleGate({ url: "https://onlinelibrary.wiley.com/doi/x", title: "Just a moment..." }).status, "verification-required");
  assert.equal(classifyArticleGate({ url: "https://x.org/", challenge: true }).status, "verification-required");
  assert.equal(classifyArticleGate({ url: "https://x.org/", text: "Please verify you are human to continue" }).status, "verification-required");
});

test("classifyArticleGate recognizes institutional sign-in redirects", () => {
  for (const url of [
    "https://idp.example.edu/idp/profile/SAML2/Redirect/SSO?execution=e1s1",
    "https://login.openathens.net/auth/example.org/o/123",
    "https://www.example.org/Shibboleth.sso/Login?target=x",
    "https://wayf.example.org/wayf?entityID=x",
  ]) {
    const gate = classifyArticleGate({ url, title: "Sign in" });
    assert.equal(gate?.status, "sign-in-required", url);
    assert.match(gate.hint, /openSignIn/);
  }
});

test("classifyArticleGate leaves article pages alone", () => {
  assert.equal(classifyArticleGate({ url: "https://www.nature.com/articles/s41586-020-0000-0", title: "A paper | Nature", text: "Abstract ..." }), null);
  assert.equal(classifyArticleGate({ url: "https://link.springer.com/article/10.1007/x", title: "Login-free methods for graphs" }), null);
});

test("annotateAccess marks partial results without full text that are not open access", () => {
  const paywalled = annotateAccess({ status: "partial", title: "T", abstract: "A", access: { fullAccess: false, openAccess: false } });
  assert.equal(paywalled.fullTextMissing, true);
  assert.match(paywalled.accessHint, /sign in/i);
  assert.equal(annotateAccess({ status: "partial", title: "T", access: { fullAccess: false, openAccess: true } }).fullTextMissing, undefined);
  assert.equal(annotateAccess({ status: "ok", title: "T", access: { fullAccess: false } }).fullTextMissing, undefined);
  assert.equal(annotateAccess({ status: "unsupported-publisher" }).fullTextMissing, undefined);
});

test("fetch returns sign-in-required when the DOI resolves to an institutional sign-in page", async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "doi-article-test-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const signIn = { url: "https://idp.example.edu/idp/profile/SAML2/Redirect/SSO", title: "Sign in", text: "", challenge: false };
  const page = {
    current: "about:blank",
    url: () => page.current,
    isClosed: () => false,
    async goto() { page.current = signIn.url; },
    async waitForTimeout() {},
    async evaluate() { return signIn; },
    async close() {},
  };
  const handle = { newPage: async () => page };
  const host = {
    browser: { launch: async () => handle },
    read: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    write: async () => {},
  };
  const doi = await create({ host, cacheDir });
  const result = await doi.fetch("10.1000/example");
  assert.equal(result.status, "sign-in-required");
  assert.equal(result.doi, "10.1000/example");
  assert.equal(result.resolvedUrl, signIn.url);
});
