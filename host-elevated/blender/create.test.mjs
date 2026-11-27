import assert from "node:assert/strict";
import test from "node:test";
import create from "./create.mjs";

test("open reuses an existing local Blender Python profile without launching", async () => {
  const host = { profiles: { list: () => [{ on: "host-blender-py", language: "python" }] } };
  const blender = create({ host }, { exe: "nonexistent-blender.exe" });
  assert.deepEqual(Object.keys(blender), ["open", "install"]);
  assert.equal(await blender.open(), "host-blender-py");
});
