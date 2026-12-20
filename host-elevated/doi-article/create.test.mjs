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

async function fakeReader({ execution, ready = true } = {}) {
  const opened = Promise.withResolvers();
  const pages = new Set();
  let peak = 0;
  const web = {
    async newPage() {
      let url = "about:blank";
      const page = {
        url: () => url,
        isClosed: () => !pages.has(page),
        async close() { pages.delete(page); },
        async evaluate(fn, arg) {
          if (typeof arg === "string") { url = arg; opened.resolve(); return; }
          if (arg?.doi) return {
            doi: arg.doi, title: "Article", authors: ["Author"], abstract: "Summary",
            sections: [{ title: "Body" }], references: ["Reference"], resolvedUrl: url,
          };
          if (url.includes("/epdf/") && fn.toString().includes("getOutline"))
            return { ok: true, pageCount: 2, sections: [{ title: "PDF" }] };
          return ready;
        },
      };
      pages.add(page);
      peak = Math.max(peak, pages.size);
      return page;
    },
  };
  const host = {
    browser: { launch: async () => web },
    read: async () => { throw new Error("missing"); },
    write: async () => {},
  };
  const background = { execution: {
    current: () => execution,
    progress(fields) {
      let done = 0;
      execution.progress({ ...fields, done });
      return { update() { execution.progress({ ...fields, done: ++done }); } };
    },
  } };
  const doi = await create({ host, cacheDir: "fake", background });
  return { doi, pages, opened: opened.promise, peak: () => peak };
}

test("fetchMany awaits ordered unique results, reports progress and closes pages", async () => {
  const progress = [];
  const { doi, pages, peak } = await fakeReader({
    execution: { signal: new AbortController().signal, progress: p => progress.push(p) },
  });
  const a = "10.1103/PhysRevA.a", b = "10.1103/PhysRevB.b";
  const batch = await doi.fetchMany([b, a, b], { concurrency: 1 });
  assert.equal(batch.status, "done");
  assert.deepEqual(batch.results.map(r => r.doi), [b, a]);
  assert.ok(batch.results.every(r => r.result.status === "ok"));
  assert.equal(peak(), 1);
  assert.equal(pages.size, 0);
  assert.deepEqual(progress.map(p => p.done), [0, 1, 2]);
  assert.equal(progress[0].unit, "articles");
});

test("ACM fetch waits for the reader and explicit polling still works", async () => {
  const { doi, pages } = await fakeReader();
  const result = await doi.fetch("10.1145/abc", { tickMs: 100 });
  assert.equal(result.status, "ok");
  assert.equal(result.pdfPageCount, 2);
  assert.equal(pages.size, 0);
  assert.equal((await doi.fetch("10.1145/other", { wait: false })).status, "pending");
  assert.equal((await doi.poll("10.1145/other")).phase, "reader");
  assert.equal((await doi.poll("10.1145/other")).status, "ok");
  await doi.fetch("10.1145/switch", { wait: false });
  assert.equal((await doi.fetch("10.1145/switch", { tickMs: 100 })).status, "ok");
  assert.equal(pages.size, 0);
});

test("Host cancellation stops an awaited batch, detached batches own their cancellation", async () => {
  const controller = new AbortController();
  const { doi, pages, opened } = await fakeReader({
    ready: false, execution: { signal: controller.signal, progress() {} },
  });
  const promise = doi.fetchMany(["10.1145/abc"], { tickMs: 5000 });
  await opened;
  controller.abort();
  await assert.rejects(promise, { name: "AbortError" });
  assert.equal(pages.size, 0);
  const batch = await doi.submitMany(["10.1145/abc"], { tickMs: 5000 });
  assert.equal(batch.status, "running");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await doi.pollBatch(batch.id)).active, 1);
  assert.equal((await doi.cancelBatch(batch.id)).status, "cancelled");
  assert.deepEqual((await doi.collectBatch(batch.id)).results, []);
  assert.equal(pages.size, 0);
  const timeout = await doi.submitMany(["10.1145/timeout"], { timeoutMs: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await doi.collectBatch(timeout.id)).results[0].result.status, "source-not-ready");
  assert.equal(pages.size, 0);
});
