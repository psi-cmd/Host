import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeAllHostSessions, HostEditError, runHostEdit } from "./runtime.mjs";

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

let libraryDir = "";
let previousLibraryDir;

test.beforeEach(() => {
  previousLibraryDir = process.env.HOST_ELEVATED_DIR;
  libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-elevated-"));
  process.env.HOST_ELEVATED_DIR = libraryDir;
});

test.afterEach(async () => {
  await closeAllHostSessions("test done");
  if (libraryDir) fs.rmSync(libraryDir, { recursive: true, force: true });
  libraryDir = "";
  if (previousLibraryDir === undefined) delete process.env.HOST_ELEVATED_DIR;
  else process.env.HOST_ELEVATED_DIR = previousLibraryDir;
});

test("register lists summary only, doc omits source, load search uses the question", async () => {
  const result = await runHostEdit(`
host.ns.lab = { marker: 1 };
host.elevated.register({
  name: "lab",
  summary: "query a prepared lab",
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
  assert.deepEqual(result.value.listed, [{ name: "lab", summary: "query a prepared lab" }]);
  assert.deepEqual(result.value.listedKeys, ["name", "summary"]);
  assert.equal(result.value.hasSource, false);
  assert.equal(result.value.documented.name, "lab");
  assert.equal(result.value.documented.summary, "query a prepared lab");
  assert.match(result.value.documented.doc, /Guarantees search/);
  assert.equal(result.value.searchType, "function");
  assert.equal(result.value.found.question, "b");
  assert.equal(result.value.found.label, "alpha");
  assert.equal(result.value.found.hostId, result.id);
});

test("source returns registerable factory text; doc still omits it", async () => {
  const result = await runHostEdit(`
host.elevated.register({
  name: "lab",
  summary: "query a prepared lab",
  doc: "Guarantees search(question).",
  source: ${JSON.stringify(SEARCH_FACTORY)},
});
const pulled = host.elevated.source("lab");
host.elevated.register({
  name: "lab",
  summary: "query a prepared lab",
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
host.elevated.register({
  name: "lab",
  summary: "first",
  doc: "one",
  source: ${JSON.stringify(SEARCH_FACTORY)},
});
host.elevated.register({
  name: "lab",
  summary: "second",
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
  assert.deepEqual(result.value.listed, [{ name: "lab", summary: "second" }]);
  assert.equal(result.value.doc.doc.trim(), "two");
  assert.equal(result.value.found.question, "b");
  assert.equal(result.value.found.label, "beta");
});

test("load fails when factory source closes over page", async () => {
  await runHostEdit(`
host.elevated.register({
  name: "leaky",
  summary: "closes over page",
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
return host.elevated.register({
  name: "keepme",
  summary: "survives close",
  doc: "disk",
  source: ${JSON.stringify(SEARCH_FACTORY)},
});
`);
  assert.deepEqual(first.value, { name: "keepme", summary: "survives close" });
  await runHostEdit("return await host.close();", { id: first.id });
  const second = await runHostEdit("return host.elevated.list();");
  assert.notEqual(second.id, first.id);
  assert.deepEqual(second.value, [{ name: "keepme", summary: "survives close" }]);
});
