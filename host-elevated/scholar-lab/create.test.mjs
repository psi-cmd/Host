import assert from "node:assert/strict";
import test from "node:test";
import create, { classifyScholarPage } from "./create.mjs";

test("classifyScholarPage accepts a page with the search box", () => {
  assert.equal(classifyScholarPage({ input: true, signInLink: true }), null);
});

test("classifyScholarPage reports a Google sign-in page or sign-in link", () => {
  assert.equal(classifyScholarPage({ url: "https://accounts.google.com/v3/signin/identifier?x=1" }).code, "SCHOLAR_LAB_SIGN_IN_REQUIRED");
  const linked = classifyScholarPage({ url: "https://scholar.google.com/scholar_labs/search", signInLink: true });
  assert.equal(linked.code, "SCHOLAR_LAB_SIGN_IN_REQUIRED");
  assert.match(linked.message, /openSignIn/);
});

test("classifyScholarPage reports CAPTCHA and unusual-traffic blocks", () => {
  assert.equal(classifyScholarPage({ url: "https://www.google.com/sorry/index?continue=x" }).code, "SCHOLAR_LAB_BLOCKED");
  assert.equal(classifyScholarPage({ url: "https://scholar.google.com/", captcha: true }).code, "SCHOLAR_LAB_BLOCKED");
  assert.equal(
    classifyScholarPage({ url: "https://scholar.google.com/", text: "Our systems have detected unusual traffic from your computer network." }).code,
    "SCHOLAR_LAB_BLOCKED",
  );
});

test("classifyScholarPage reports anything else as unavailable with the page identity", () => {
  const error = classifyScholarPage({ url: "https://scholar.google.com/x", title: "Error 404" });
  assert.equal(error.code, "SCHOLAR_LAB_PAGE_UNAVAILABLE");
  assert.deepEqual(error.details, { url: "https://scholar.google.com/x", title: "Error 404" });
});

function fakeHost(state, { gotoError } = {}) {
  const pages = [];
  const handle = {
    headless: true,
    async newPage() {
      const page = {
        closed: false,
        current: "about:blank",
        isClosed: () => page.closed,
        url: () => page.current,
        async goto(url) {
          if (gotoError) throw gotoError;
          page.current = state.url ?? url;
        },
        locator: () => ({ waitFor: async () => { if (!state.input) throw new Error("Timeout 15000ms exceeded."); }, fill: async () => {} }),
        evaluate: async () => state,
        waitForTimeout: async () => {},
      };
      pages.push(page);
      return page;
    },
    async setHeadless(value) {
      handle.headless = value;
      for (const page of pages) page.closed = true;
      return handle;
    },
  };
  return { host: { browser: { launch: async () => handle } }, pages };
}

test("search throws SCHOLAR_LAB_SIGN_IN_REQUIRED when Google asks for sign-in", async () => {
  const { host } = fakeHost({ url: "https://accounts.google.com/v3/signin/identifier", title: "Sign in", input: false });
  const scholar = await create({ host });
  await assert.rejects(() => scholar.search("graph neural networks"), (error) => error.code === "SCHOLAR_LAB_SIGN_IN_REQUIRED");
  assert.deepEqual(
    { signedIn: (await scholar.signInStatus()).signedIn },
    { signedIn: false },
  );
});

test("a navigation failure is SCHOLAR_LAB_UNREACHABLE", async () => {
  const { host } = fakeHost({ input: true }, { gotoError: new Error("page.goto: Timeout 30000ms exceeded.") });
  const scholar = await create({ host });
  await assert.rejects(() => scholar.search("q"), (error) => error.code === "SCHOLAR_LAB_UNREACHABLE");
});

test("openSignIn restarts headed and the next search opens a fresh page", async () => {
  const state = { url: "https://scholar.google.com/scholar_labs/search", input: true };
  const { host, pages } = fakeHost(state);
  const scholar = await create({ host });
  assert.equal((await scholar.signInStatus()).signedIn, true);
  const opened = await scholar.openSignIn();
  assert.equal(opened.status, "sign-in-open");
  assert.equal(scholar.headless, false);
  assert.equal(pages[0].closed, true, "the restart closed the page opened before it");
  assert.equal(pages.length, 2, "the sign-in page is a new page");
  await scholar.setHeadless(true);
  await scholar.start("q");
  assert.equal(pages.length, 3, "after the restart the adapter opens its own page again");
});

test("search waits for a result, explicit waits and polls can return pending", async () => {
  const { host, pages } = fakeHost({ input: true });
  const controller = new AbortController();
  const phases = [];
  const scholar = await create({ host, background: { execution: { current: () =>
    ({ signal: controller.signal, progress: { update: text => phases.push(text) } }) } } });
  await scholar.signInStatus();
  const page = pages[0];
  let reads = 0;
  page.evaluate = async (_, args) => args && (++reads === 3 ? { status: "ok" } : { status: "pending" });
  assert.equal((await scholar.search("q")).status, "ok");
  assert.deepEqual(phases, ["submitting", "waiting"]);
  assert.equal((await scholar.followUp("more", { waitMs: 0 })).status, "pending");
  assert.equal((await scholar.poll("more")).status, "pending");
  page.waitForTimeout = async ms => { if (ms === 400) controller.abort(); };
  await assert.rejects(scholar.search("cancel"), { name: "AbortError" });
});
