import assert from "node:assert/strict";
import test from "node:test";
import { applyChunksToText, parsePatch } from "./v4a.mjs";

const SOURCE = "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 1;\n}\n";

function apply(body) {
  const patch = `*** Begin Patch\n*** Update File: demo.js\n${body}\n*** End Patch`;
  return applyChunksToText(SOURCE, parsePatch(patch).hunks[0].chunks, "demo.js");
}

test("an ambiguous hunk lists every candidate with the line above it", () => {
  assert.throws(() => apply("@@\n-  return 1;\n+  return 2;"), (error) => {
    assert.equal(error.code, "PATCH_AMBIGUOUS_HUNK_MATCH");
    assert.deepEqual(error.matchLines, [2, 6]);
    assert.match(error.message, /matched multiple locations at lines 2 and 6/);
    assert.match(error.message, /line 6, below line 5: "function b\(\) \{"/);
    assert.match(error.message, /"@@ <line>"/);
    return true;
  });
});

test("an @@ anchor naming a unique line resolves the ambiguity", () => {
  assert.equal(apply("@@ function b() {\n-  return 1;\n+  return 2;"), SOURCE.replace(/(function b\(\) \{\n) {2}return 1;/, "$1  return 2;"));
});

test("an @@ anchor ignores candidates before the previous hunk", () => {
  assert.equal(
    apply("@@\n function a() {\n-  return 1;\n+  return 2;\n@@   return 1;\n-}\n+} // b"),
    "function a() {\n  return 2;\n}\n\nfunction b() {\n  return 1;\n} // b\n",
  );
});

test("a missing hunk reports the closest partial match and where it diverges", () => {
  assert.throws(() => apply("@@\n function b() {\n-  return 3;\n+  return 2;"), (error) => {
    assert.equal(error.code, "PATCH_NO_HUNK_MATCH");
    assert.match(error.message, /found 0 matches/);
    assert.match(error.message, /closest candidate at line 5 matches 1\/2 line\(s\), then expected " {2}return 3;" but found " {2}return 1;" at line 6/);
    return true;
  });
});
