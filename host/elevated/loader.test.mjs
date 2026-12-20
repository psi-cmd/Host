import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hostBrowserSessionCount, setHostBrowserLaunchForTest } from "../automation/browser.mjs";
import { setHostFridaForTest } from "../frida.mjs";
import {
  applyElevatedCatalogToSkill,
  ELEVATED_CATALOG_TOKEN,
  elevatedCapabilityCacheDir,
  importElevatedFactory,
  MAX_USAGE_LINE_CHARS,
  normalizeUsageLine,
  renderElevatedCatalog,
} from "./loader.mjs";
import { closeAllHostSessions, HostEditError, runHostEdit } from "../runtime.mjs";
import { missingRequirement } from "../testing/requirements.mjs";

const SEARCH_FACTORY = `async ({ host }) => {
  const label = "alpha";
  return {
    search: async (question) => ({ question, label, hostId: host.id }),
  };
}`;

const OTHER_FACTORY = `async ({ host }) => {
  const label = "beta";
  return {
    search: async (question) => ({ question, label }),
  };
}`;

const PAGE_FACTORY = `async ({ host }) => {
  const url = page.url();
  return { search: async (question) => ({ question, url }) };
}`;

const USAGE_LINE = "load then search(question) → {question, label}.";

let libraryDir = "";
let cacheDir = "";
let previousLibraryDir;
let previousCacheDir;

test.beforeEach(() => {
  previousLibraryDir = process.env.HOST_ELEVATED_DIR;
  previousCacheDir = process.env.HOST_ELEVATED_CACHE_DIR;
  libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-elevated-"));
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-elevated-cache-"));
  process.env.HOST_ELEVATED_DIR = libraryDir;
  process.env.HOST_ELEVATED_CACHE_DIR = cacheDir;
});

test.afterEach(async () => {
  await closeAllHostSessions("test done");
  if (libraryDir) fs.rmSync(libraryDir, { recursive: true, force: true });
  if (cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
  libraryDir = "";
  cacheDir = "";
  if (previousLibraryDir === undefined) delete process.env.HOST_ELEVATED_DIR;
  else process.env.HOST_ELEVATED_DIR = previousLibraryDir;
  if (previousCacheDir === undefined) delete process.env.HOST_ELEVATED_CACHE_DIR;
  else process.env.HOST_ELEVATED_CACHE_DIR = previousCacheDir;
});

test("usageLine must be a single non-empty line", () => {
  assert.equal(normalizeUsageLine("  load then search(q).  "), "load then search(q).");
  assert.throws(() => normalizeUsageLine(""), /usageLine must be a non-empty string/);
  assert.throws(() => normalizeUsageLine("a\nb"), /single line/);
  assert.throws(() => normalizeUsageLine("x".repeat(MAX_USAGE_LINE_CHARS + 1)), /exceeds/);
});

test("renderElevatedCatalog skips entries without usageLine", () => {
  assert.equal(renderElevatedCatalog([]), "*(none)*");
  assert.equal(
    renderElevatedCatalog([
      { name: "lab", summary: "x", usageLine: "load then search(q)." },
      { name: "old", summary: "y", usageLine: "" },
    ]),
    "- `lab` — load then search(q).",
  );
});

test("applyElevatedCatalogToSkill replaces the skill token", () => {
  const skill = `intro\n${ELEVATED_CATALOG_TOKEN}\noutro`;
  const text = applyElevatedCatalogToSkill(skill, [{ name: "lab", usageLine: "load then search(q)." }]);
  assert.equal(text, "intro\n- `lab` — load then search(q).\noutro");
  assert.equal(applyElevatedCatalogToSkill("no token", [{ name: "lab", usageLine: "x" }]), "no token");
});

test("applyElevatedCatalogToSkill can list only named capabilities", () => {
  const items = [
    { name: "lab", usageLine: "lab line." },
    { name: "repo", usageLine: "repo line." },
    { name: "mail", usageLine: "mail line." },
  ];
  assert.equal(
    applyElevatedCatalogToSkill("{{elevated_catalog: repo, lab, missing }}", items),
    "- `repo` — repo line.\n- `lab` — lab line.",
  );
  assert.equal(applyElevatedCatalogToSkill("{{elevated_catalog:missing}}", items), "*(none)*");
});

test("capability authoring guidance is available on demand", async () => {
  const result = await runHostEdit('return host.doc("elevated");');
  assert.match(result.value, /For a new capability, first inspect one peer's/);
  assert.match(result.value, /await host\.elevated\.register/);
  assert.match(result.value, /Host-process ESM factory/);
  assert.match(result.value, /npm root -g/);
});

test("importElevatedFactory refreshes the full transitive capability module graph", async () => {
  const dir = path.join(libraryDir, "graph-refresh");
  fs.mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, "create.mjs");
  const runtime = path.join(dir, "runtime.mjs");
  const value = path.join(dir, "value.mjs");
  fs.writeFileSync(entry, `import { readValue } from "./runtime.mjs"; export default async () => ({ value: readValue() });
`);
  fs.writeFileSync(runtime, `import { value } from "./value.mjs"; export const readValue = () => value;
`);
  fs.writeFileSync(value, `export const value = "one";
`);

  const alias = path.join(libraryDir, "graph-alias");
  fs.symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  const linkedEntry = path.join(alias, "create.mjs");
  const firstFactory = await importElevatedFactory(linkedEntry, { instance: "graph-one" });
  assert.equal((await firstFactory({})).value, "one");

  fs.writeFileSync(value, `export const value = "two";
`);
  const secondFactory = await importElevatedFactory(linkedEntry, { instance: "graph-two" });
  assert.equal((await secondFactory({})).value, "two");
});

test("register lists summary and usageLine; doc omits source", async () => {
  const result = await runHostEdit(`
host.ns.lab = { marker: 1 };
await host.elevated.register({
  name: "lab",
  summary: "query a prepared lab",
  usageLine: ${JSON.stringify(USAGE_LINE)},
  doc: "Guarantees search(question). Does not keep a browser.",
  source: ${JSON.stringify(SEARCH_FACTORY)},
});
const listed = host.elevated.list();
const documented = host.elevated.doc("lab");
host.ns.loaded = await host.elevated.load("lab");
const found = await host.ns.loaded.search("b");
return {
  marker: host.ns.lab.marker,
  listed,
  documented,
  listedKeys: listed.length ? Object.keys(listed[0]).sort() : [],
  docKeys: Object.keys(documented).sort(),
  hasSource: Object.hasOwn(documented, "source"),
  searchType: typeof host.ns.loaded.search,
  found,
};
`);
  assert.equal(result.value.marker, 1);
  assert.deepEqual(result.value.listed, [
    { name: "lab", summary: "query a prepared lab", usageLine: USAGE_LINE },
  ]);
  assert.deepEqual(result.value.listedKeys, ["name", "summary", "usageLine"]);
  assert.deepEqual(result.value.docKeys, ["doc", "name", "summary", "usageLine"]);
  assert.equal(result.value.hasSource, false);
  assert.equal(result.value.documented.name, "lab");
  assert.equal(result.value.documented.summary, "query a prepared lab");
  assert.equal(result.value.documented.usageLine, USAGE_LINE);
  assert.match(result.value.documented.doc, /Guarantees search/);
  assert.equal(result.value.searchType, "function");
  assert.equal(result.value.found.question, "b");
  assert.equal(result.value.found.label, "alpha");
  assert.equal(result.value.found.hostId, result.id);
});

function writeCapability(root, name, factory, summary) {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, "create.mjs"), `export default ${factory}
`);
  fs.writeFileSync(path.join(root, name, "meta.json"), JSON.stringify({ name, summary, usageLine: USAGE_LINE, requires: [] }));
}

test("load checks meta.json requires and list reports readiness", async (t) => {
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-elevated-requires-"));
  const previous = process.env.HOST_ELEVATED_PATH;
  process.env.HOST_ELEVATED_PATH = extraDir;
  process.env.HOST_TEST_REQUIRES_SECRET = "set";
  t.after(() => {
    fs.rmSync(extraDir, { recursive: true, force: true });
    delete process.env.HOST_TEST_REQUIRES_SECRET;
    if (previous === undefined) delete process.env.HOST_ELEVATED_PATH;
    else process.env.HOST_ELEVATED_PATH = previous;
  });
  const withRequires = (name, requires) => {
    writeCapability(extraDir, name, SEARCH_FACTORY, name);
    const file = path.join(extraDir, name, "meta.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), requires }));
  };
  withRequires("needs-tool", [
    "free-text note, never checked",
    { kind: "exe", name: "host-test-missing-tool-7f3a", hint: "Install the tool.", doc: "docs/agent-setup/tool.md" },
    { kind: "secret", name: ["HOST_TEST_ABSENT_KEY", "HOST_TEST_REQUIRES_SECRET"] },
    { kind: "platform", name: [process.platform] },
    { kind: "npm", name: "host-test-missing-package-7f3a", optional: true },
  ]);
  withRequires("has-all", [{ kind: "file", name: "package.json" }, { kind: "npm", name: "sharp" }]);

  const listed = await runHostEdit(`return host.elevated.list().filter((c) => ["needs-tool", "has-all"].includes(c.name)).map(({ name, ready, missing }) => ({ name, ready, missing: missing?.map((m) => m.name) }));`);
  assert.deepEqual(listed.value, [
    { name: "has-all" },
    { name: "needs-tool", ready: false, missing: ["host-test-missing-tool-7f3a"] },
  ]);
  const doc = await runHostEdit(`const d = host.elevated.doc("needs-tool"); return { missing: d.missing.map((m) => m.kind), optional: d.optionalMissing.map((m) => m.kind) };`);
  assert.deepEqual(doc.value, { missing: ["exe"], optional: ["npm"] });
  await assert.rejects(
    () => runHostEdit(`return await host.elevated.load("needs-tool");`),
    (error) => error.code === "HOST_CAPABILITY_UNAVAILABLE"
      && /Install the tool\./.test(error.message)
      && /docs\/agent-setup\/tool\.md/.test(error.message),
  );
  const ok = await runHostEdit(`return (await (await host.elevated.load("has-all")).search("q")).label;`);
  assert.equal(ok.value, "alpha");
});

test("elevated.list marks Self providers", async (t) => {
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-elevated-provider-"));
  const previous = process.env.HOST_ELEVATED_PATH;
  process.env.HOST_ELEVATED_PATH = extraDir;
  t.after(() => {
    fs.rmSync(extraDir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.HOST_ELEVATED_PATH;
    else process.env.HOST_ELEVATED_PATH = previous;
  });
  writeCapability(extraDir, "relay", SEARCH_FACTORY, "a provider");
  writeCapability(extraDir, "plain", SEARCH_FACTORY, "not a provider");
  const metaFile = path.join(extraDir, "relay", "meta.json");
  fs.writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaFile, "utf8")), selfProvider: true }));
  const result = await runHostEdit(`return host.elevated.list().filter((c) => ["relay", "plain"].includes(c.name));`);
  assert.deepEqual(result.value.map(({ name, selfProvider }) => ({ name, selfProvider })), [
    { name: "plain", selfProvider: undefined },
    { name: "relay", selfProvider: true },
  ]);
});

test("HOST_ELEVATED_PATH adds read-only directories after the primary one", async (t) => {
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-elevated-extra-"));
  const previous = process.env.HOST_ELEVATED_PATH;
  process.env.HOST_ELEVATED_PATH = ["", extraDir, libraryDir].join(path.delimiter);
  t.after(() => {
    fs.rmSync(extraDir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.HOST_ELEVATED_PATH;
    else process.env.HOST_ELEVATED_PATH = previous;
  });
  writeCapability(extraDir, "shared", SEARCH_FACTORY, "from the extra directory");
  writeCapability(extraDir, "lab", OTHER_FACTORY, "shadowed copy");
  writeCapability(libraryDir, "lab", SEARCH_FACTORY, "primary copy");
  const result = await runHostEdit(`
const listed = host.elevated.list().map(({ name, summary }) => ({ name, summary }));
const shared = await (await host.elevated.load("shared")).search("q");
const lab = await (await host.elevated.load("lab")).search("q");
await host.elevated.register({ name: "shared", summary: "registered", usageLine: ${JSON.stringify(USAGE_LINE)}, source: ${JSON.stringify(OTHER_FACTORY)} });
const replaced = await (await host.elevated.load("shared")).search("q");
return { listed, shared: shared.label, lab: lab.label, replaced: replaced.label };
`);
  assert.deepEqual(result.value.listed, [
    { name: "lab", summary: "primary copy" },
    { name: "shared", summary: "from the extra directory" },
  ]);
  assert.equal(result.value.shared, "alpha");
  assert.equal(result.value.lab, "alpha");
  // register writes to the primary directory, which then shadows the extra copy.
  assert.equal(result.value.replaced, "beta");
  assert.ok(fs.existsSync(path.join(libraryDir, "shared", "create.mjs")));
  assert.match(fs.readFileSync(path.join(extraDir, "shared", "create.mjs"), "utf8"), /alpha/);
});

test("load injects repo-scoped cacheDir and remove preserves runtime data", async () => {
  const source = 'async ({ cacheDir }) => ({ cacheDir })';
  const first = await runHostEdit(`
await host.elevated.register({
  name: "path-lab",
  summary: "test capability paths",
  usageLine: "load then inspect paths.",
  doc: "test",
  source: ${JSON.stringify(source)},
});
host.ns.paths = await host.elevated.load("path-lab");
return host.ns.paths;
`);
  assert.equal(first.value.cacheDir, elevatedCapabilityCacheDir("path-lab"));
  fs.writeFileSync(path.join(first.value.cacheDir, "keep.txt"), "keep");
  await assert.rejects(
    () => runHostEdit('return host.elevated.remove("path-lab");', { id: first.id }),
    /elevated\.remove\(name\) is deprecated and does not delete anything.*elevated\.load\(name, opts\) again.*newly returned object.*delete its capability folder directly/i,
  );
  assert.equal(fs.existsSync(path.join(libraryDir, "path-lab")), true, "deprecated remove must be non-destructive");
  assert.equal(fs.readFileSync(path.join(first.value.cacheDir, "keep.txt"), "utf8"), "keep");
});

test("elevated factories receive internal background CDP primitives", async () => {
  const source = `async ({ background }) => ({
    keys: Object.keys(background.cdp).sort(),
    list: typeof background.cdp.list,
    attach: typeof background.cdp.attach,
    newPage: typeof background.cdp.newPage,
  })`;
  const result = await runHostEdit(`
await host.elevated.register({
  name: "background-lab",
  summary: "background context probe",
  usageLine: "load then inspect background context.",
  doc: "test",
  source: ${JSON.stringify(source)},
});
return await host.elevated.load("background-lab");
`);
  assert.deepEqual(result.value.keys, ["attach", "list", "newPage"]);
  assert.equal(result.value.list, "function");
  assert.equal(result.value.attach, "function");
  assert.equal(result.value.newPage, "function");
});

test("retained elevated capabilities use the current flow apply for Frida", async () => {
  let detachCount = 0;
  setHostFridaForTest({
    async getLocalDevice() {
      return {
        async enumerateProcesses() { return [{ pid: 4242, name: "target.exe" }]; },
        async attach() {
          return {
            detached: { connect() {}, disconnect() {} },
            isDetached: false,
            async detach() { detachCount += 1; this.isDetached = true; },
          };
        },
      };
    },
  });
  try {
    const source = `async ({ host, background }) => ({
      async start() {
        const processes = await background.host.current().frida.list();
        const session = await background.host.current().frida.attach(4242);
        host.ns.session = session;
        return { processes, pid: session.pid };
      },
      async staleList() { return host.frida.list(); },
      lateList() { return this.late; },
      scheduleLateList() {
        setTimeout(async () => {
          try { await background.host.current().frida.list(); this.late = "allowed"; }
          catch (error) { this.late = String(error.message); }
        }, 10);
      },
      async stop() { await host.ns.session.close(); delete host.ns.session; return true; },
    })`;
    const first = await runHostEdit(`
await host.elevated.register({
  name: "retained-frida-lab",
  summary: "retained Frida test",
  usageLine: "load then start and stop.",
  doc: "test",
  source: ${JSON.stringify(source)},
});
host.ns.lab = await host.elevated.load("retained-frida-lab");
host.ns.lab.scheduleLateList();
return true;
`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = await runHostEdit(`
let staleError = "";
try { await host.ns.lab.staleList(); } catch (error) { staleError = String(error.message); }
return { staleError, lateList: host.ns.lab.lateList(), started: await host.ns.lab.start() };
`, { id: first.id });
    assert.match(second.value.staleError, /only valid during this apply/);
    assert.match(second.value.lateList, /only valid during this apply/);
    assert.deepEqual(second.value.started.processes, [{ pid: 4242, name: "target.exe" }]);
    assert.equal(second.value.started.pid, 4242);
    const third = await runHostEdit("return await host.ns.lab.stop();", { id: first.id });
    assert.equal(third.value, true);
    assert.equal(detachCount, 1);
  } finally {
    setHostFridaForTest();
  }
});

test("cancellation drains a retained capability and keeps its namespace claim during cleanup", async () => {
  const source = `async ({background}) => ({
    async work() {
      const execution = background.execution.current();
      execution.progress({phase: "moving", done: 2, total: 5});
      await new Promise(resolve => execution.signal.addEventListener("abort", resolve, {once:true}));
      await new Promise(resolve => setTimeout(resolve, 150));
      return "late value";
    }
  })`;
  const { id } = await runHostEdit(`
    await host.elevated.register({
      name: "work-lab", summary: "cancellation test", usageLine: "load then work()", doc: "test",
      source: ${JSON.stringify(source)}
    });
    host.ns.work = await host.elevated.load("work-lab");
  `);
  const receipt = await runHostEdit("await host.ns.work.work(); host.ns.bad = true;", { id, timeoutMs: 15 });
  const target = JSON.stringify(receipt.execution.id);
  assert.match(receipt.execution.trace, /work-lab\.work running \S+ moving 2\/5/);
  const stop = await runHostEdit(`return host.execution.cancel(${target})`, { id });
  assert.match(stop.background, /cancelling/);
  await assert.rejects(runHostEdit("delete host.ns.work", { id }), { code: "HOST_NS_BUSY" });
  const ended = await runHostEdit(`return await host.execution.wait(${target}, {ms: 2000})`, { id });
  assert.equal(ended.value.state, "cancelled");
  assert.equal(ended.background, undefined);
  assert.equal((await runHostEdit("return delete host.ns.work && !host.ns.bad", { id })).value, true);
});

test("an ordinary elevated promise outlives the foreground wait", async () => {
  const source = `async () => ({
    wait: ms => new Promise(resolve => setTimeout(() => resolve("done"), ms)),
  })`;
  const first = await runHostEdit(`
await host.elevated.register({
  name: "deadline-lab",
  summary: "bounded external wait",
  usageLine: "load then wait(ms).",
  doc: "test",
  source: ${JSON.stringify(source)},
});
host.ns.deadlineLab = await host.elevated.load("deadline-lab");
return true;
`);
  const started = Date.now();
  const result = await runHostEdit(`return await host.ns.deadlineLab.wait(120);`, { id: first.id, timeoutMs: 40 });
  assert.equal(result.execution.state, "running");
  const finished = await runHostEdit(
    `return await host.execution.wait(${JSON.stringify(result.execution.id)}, { ms: 3000 });`,
    { id: first.id },
  );
  assert.equal(finished.value.state, "succeeded");
  assert.equal(finished.value.value, "done");
  assert.ok(Date.now() - started >= 100);
});

test("register without usageLine is rejected", async () => {
  await assert.rejects(
    () =>
      runHostEdit(`
await host.elevated.register({
  name: "lab",
  summary: "query a prepared lab",
  doc: "Guarantees search(question).",
  source: ${JSON.stringify(SEARCH_FACTORY)},
});
`),
    (error) => {
      assert.ok(error instanceof HostEditError);
      assert.match(error.message, /usageLine must be a non-empty string/);
      return true;
    },
  );
});

test("source returns registerable factory text; doc still omits it", async () => {
  const result = await runHostEdit(`
await host.elevated.register({
  name: "lab",
  summary: "query a prepared lab",
  usageLine: ${JSON.stringify(USAGE_LINE)},
  doc: "Guarantees search(question).",
  source: ${JSON.stringify(SEARCH_FACTORY)},
});
const pulled = host.elevated.source("lab");
await host.elevated.register({
  name: "lab",
  summary: "query a prepared lab",
  usageLine: ${JSON.stringify(USAGE_LINE)},
  doc: "Guarantees search(question).",
  source: pulled.source.replace("alpha", "gamma"),
});
host.ns.lab = await host.elevated.load("lab");
return {
  pulled,
  again: host.elevated.source("lab"),
  documented: host.elevated.doc("lab"),
  found: await host.ns.lab.search("b"),
};
`);
  assert.equal(result.value.pulled.name, "lab");
  assert.equal(result.value.pulled.source, SEARCH_FACTORY);
  assert.match(result.value.again.source, /gamma/);
  assert.equal(Object.hasOwn(result.value.documented, "source"), false);
  assert.equal(result.value.documented.usageLine, USAGE_LINE);
  assert.equal(result.value.found.question, "b");
  assert.equal(result.value.found.label, "gamma");
});

test("source of a missing name is rejected", async () => {
  await assert.rejects(
    () => runHostEdit(`return host.elevated.source("nope");`),
    (error) => {
      assert.ok(error instanceof HostEditError);
      assert.match(error.message, /not registered/);
      return true;
    },
  );
});

test("register overwrites the same name", async () => {
  const result = await runHostEdit(`
await host.elevated.register({
  name: "lab",
  summary: "first",
  usageLine: "load then search(question) → first.",
  doc: "one",
  source: ${JSON.stringify(SEARCH_FACTORY)},
});
await host.elevated.register({
  name: "lab",
  summary: "second",
  usageLine: "load then search(question) → second.",
  doc: "two",
  source: ${JSON.stringify(OTHER_FACTORY)},
});
host.ns.lab = await host.elevated.load("lab");
return {
  listed: host.elevated.list(),
  doc: host.elevated.doc("lab"),
  found: await host.ns.lab.search("b"),
};
`);
  assert.deepEqual(result.value.listed, [
    { name: "lab", summary: "second", usageLine: "load then search(question) → second." },
  ]);
  assert.equal(result.value.doc.doc.trim(), "two");
  assert.equal(result.value.doc.usageLine, "load then search(question) → second.");
  assert.equal(result.value.found.question, "b");
  assert.equal(result.value.found.label, "beta");
});

test("load fails when factory source closes over page", async () => {
  await runHostEdit(`
await host.elevated.register({
  name: "leaky",
  summary: "closes over page",
  usageLine: "do not load this.",
  doc: "",
  source: ${JSON.stringify(PAGE_FACTORY)},
});
return host.elevated.list();
`);
  await assert.rejects(
    () =>
      runHostEdit(`
return await host.elevated.load("leaky");
`),
    (error) => {
      assert.ok(error instanceof HostEditError);
      assert.match(error.message, /page is not defined/);
      return true;
    },
  );
});

test("host.close and a new flow id still list the library entry", async () => {
  const first = await runHostEdit(`
return await host.elevated.register({
  name: "keepme",
  summary: "survives close",
  usageLine: "load then search(question).",
  doc: "disk",
  source: ${JSON.stringify(SEARCH_FACTORY)},
});
`);
  assert.deepEqual(first.value, {
    name: "keepme",
    summary: "survives close",
    usageLine: "load then search(question).",
  });
  await runHostEdit("return await host.close();", { id: first.id });
  const second = await runHostEdit("return host.elevated.list();");
  assert.notEqual(second.id, first.id);
  assert.deepEqual(second.value, [
    { name: "keepme", summary: "survives close", usageLine: "load then search(question)." },
  ]);
});

test("apply sandbox cannot fetch; factory Node can", async () => {
  await assert.rejects(
    () => runHostEdit(`return await fetch("data:text/plain,ok");`),
    (error) => {
      assert.ok(error instanceof HostEditError);
      assert.match(error.message, /fetch is not defined/);
      return true;
    },
  );

  const result = await runHostEdit(`
await host.elevated.register({
  name: "ping",
  summary: "factory fetch",
  usageLine: "load then ping().",
  doc: "",
  source: \`async ({ host }) => ({
    ping: async () => {
      const response = await fetch("data:text/plain,ok");
      return { status: response.status, text: await response.text(), hostId: host.id };
    },
  })\`,
});
host.ns.ping = await host.elevated.load("ping");
return await host.ns.ping.ping();
`);
  assert.equal(result.value.status, 200);
  assert.equal(result.value.text, "ok");
  assert.equal(result.value.hostId, result.id);
});

test("factory Node resolves npm -g sharp", { skip: missingRequirement("npm-global-sharp") }, async () => {
  const result = await runHostEdit(`
await host.elevated.register({
  name: "sharp-ping",
  summary: "global sharp",
  usageLine: "load then ping().",
  doc: "",
  source: \`async ({ host }) => ({
    ping: async () => {
      const sharp = (await import("sharp")).default;
      const buf = await sharp({
        create: { width: 2, height: 2, channels: 3, background: { r: 0, g: 0, b: 0 } },
      }).png().toBuffer();
      return { bytes: buf.length, ctor: typeof sharp, hostId: host.id };
    },
  })\`,
});
host.ns.sharp = await host.elevated.load("sharp-ping");
return await host.ns.sharp.ping();
`);
  assert.equal(result.value.ctor, "function");
  assert.ok(result.value.bytes > 0);
  assert.equal(result.value.hostId, result.id);
});



test("each elevated load receives a fresh secrets.env snapshot", async () => {
  const previous = process.env.HOST_SECRETS_FILE;
  const secretsFile = path.join(libraryDir, "secrets.env");
  process.env.HOST_SECRETS_FILE = secretsFile;
  try {
    fs.writeFileSync(secretsFile, "YOUTUBE_COOKIE=first\n");
    const first = await runHostEdit(`
await host.elevated.register({
  name: "secret-lab",
  summary: "test secret snapshots",
  usageLine: "load then read cookie snapshot.",
  doc: "test",
  source: 'async ({ secrets }) => ({ cookie: secrets.YOUTUBE_COOKIE || "" })',
});
host.ns.one = await host.elevated.load("secret-lab");
return host.ns.one;
`);
    assert.equal(first.value.cookie, "first");
    fs.writeFileSync(secretsFile, "YOUTUBE_COOKIE=second\n");
    const second = await runHostEdit(`host.ns.two = await host.elevated.load("secret-lab"); return host.ns.two;`, { id: first.id });
    assert.equal(second.value.cookie, "second");
  } finally {
    if (previous === undefined) delete process.env.HOST_SECRETS_FILE;
    else process.env.HOST_SECRETS_FILE = previous;
  }
});

test("retained elevated progress callbacks update their originating spans from another call", async () => {
  const source = `async ({ background }) => {
    let count, status, release;
    return {
      async download() {
        count = background.execution.progress({ total: 10, unit: "bytes" });
        await new Promise(resolve => { release = resolve; });
      },
      async watch() {
        status = background.execution.current().progress;
        await new Promise(resolve => { const first = release; release = () => { first(); resolve(); }; });
      },
      emit() {
        count.update(2);
        count.update();
        status.update("loading model");
        release();
      }
    };
  }`;
  const { id } = await runHostEdit(`
    await host.elevated.register({
      name: "progress-lab", summary: "trace test", usageLine: "load then download()", doc: "test",
      source: ${JSON.stringify(source)}
    });
    host.ns.lab = await host.elevated.load("progress-lab");
  `);
  const result = await runHostEdit(`
    const lab = host.ns.lab;
    const work = Promise.all([lab.download(), lab.watch()]);
    lab.emit();
    await work;
    lab.emit();
  `, { id });
  const history = await runHostEdit(`return host.execution.trace("${result.execution.id}").trace`, { id });
  assert.match(history.value, /progress-lab\.download ok \S+ 3\/10 bytes/);
  assert.match(history.value, /progress-lab\.watch ok \S+ loading model/);
  assert.doesNotMatch(history.value, /progress-lab\.emit ok \S+ (loading|3)/);
});

test("a traced browser capability retains its lease across applies and releases it on close", async t => {
  let closed = false;
  setHostBrowserLaunchForTest(async () => ({
    isConnected: () => !closed,
    close: async () => { closed = true; },
    newContext: async () => ({ newPage: async () => {
      if (closed) throw new Error("browser closed");
      return { title: "test" };
    } }),
  }));
  t.after(() => setHostBrowserLaunchForTest());
  const source = `async ({host}) => {
    const web = await host.browser.launch({});
    web.readTitle = async () => (await web.newPage()).title;
    return web;
  }`;
  const { id } = await runHostEdit(`
    await host.elevated.register({
      name: "browser-lab", summary: "browser lease", usageLine: "load then readTitle()", doc: "test",
      source: ${JSON.stringify(source)}
    });
    host.ns.web = await host.elevated.load("browser-lab");
  `);
  assert.equal(hostBrowserSessionCount(), 1);
  const read = await runHostEdit("return await host.ns.web.readTitle()", { id });
  assert.equal(read.value, "test");
  const history = await runHostEdit(`return host.execution.trace("${read.execution.id}").trace`, { id });
  assert.match(history.value, /browser-lab\.readTitle ok/);
  await runHostEdit("await host.close()", { id });
  assert.equal(hostBrowserSessionCount(), 0);

  closed = false;
  await runHostEdit(`
    const web = await host.elevated.load("browser-lab");
    host.ns.copy = { id: web.id };
    host.ns.nested = { web };
  `);
  assert.equal(hostBrowserSessionCount(), 0);
});
