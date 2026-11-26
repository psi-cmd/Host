import assert from "node:assert/strict";
import test from "node:test";
import { readHostDoc } from "./docs.mjs";

test("every advertised Host topic resolves to its own document", () => {
  const names = [...readHostDoc().matchAll(/^- `host\.doc\("([^"]+)"\)`/gm)].map((match) => match[1]);
  assert.ok(names.length > 0);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) {
    const doc = readHostDoc(name);
    assert.match(doc, /^# /, name);
    assert.notEqual(doc, readHostDoc(), name);
  }
  assert.match(readHostDoc("profiles"), /windows-pwsh-admin/);
  assert.match(readHostDoc("messaging"), /onMailAfterApplyOnce/);
  assert.match(readHostDoc("frida"), /Memory\.patchCode/);
});

test("Host topics reject unknown names, paths, and non-string inputs", () => {
  for (const topic of ["", "unknown", "../secrets.env", "constructor", "__proto__", null, {}, ["runtime"]]) {
    assert.throws(() => readHostDoc(topic), (error) => {
      assert.equal(error.code, "HOST_DOC_TOPIC_UNKNOWN");
      assert.ok(error.details.topics.includes("runtime"));
      return true;
    });
  }
});
