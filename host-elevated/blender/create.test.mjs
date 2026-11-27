import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import create from "./create.mjs";

test("open reuses an existing local Blender Python profile without launching", async () => {
  const host = { profiles: { list: () => [{ on: "host-blender-py", language: "python" }] } };
  const blender = create({ host }, { exe: "nonexistent-blender.exe" });
  assert.deepEqual(Object.keys(blender), ["open", "install"]);
  assert.equal(await blender.open(), "host-blender-py");
});

test("Blender native images encode without modifying the source scene", {skip: !process.env.BLENDER_TEST_EXE}, async () => {
  const adapter = fileURLToPath(new URL("./host_blender.py", import.meta.url));
  const script = [
    "import bpy, runpy",
    "encode = runpy.run_path(" + JSON.stringify(adapter) + ")['encode_blender_image']",
    "scene = bpy.context.scene",
    "image = bpy.data.images.new('HostImageTest', width=4, height=4)",
    "image.pixels = [1.0, 0.0, 0.0, 1.0] * 16",
    "settings = scene.render.image_settings",
    "settings.file_format = 'PNG'",
    "assert encode(image).startswith(bytes.fromhex('89504e470d0a1a0a'))",
    "settings.file_format = 'OPEN_EXR'",
    "before = (settings.file_format, settings.color_depth, settings.color_mode, len(bpy.data.scenes))",
    "assert encode(image).startswith(bytes.fromhex('89504e470d0a1a0a'))",
    "assert before == (settings.file_format, settings.color_depth, settings.color_mode, len(bpy.data.scenes))",
    "print('HOST_BLENDER_IMAGE_OK')",
  ].join("\n");
  const {stdout} = await promisify(execFile)(process.env.BLENDER_TEST_EXE, [
    "--background", "--factory-startup", "--python-exit-code", "1", "--python-expr", script,
  ], {timeout:30000, windowsHide:true});
  assert.match(stdout, /HOST_BLENDER_IMAGE_OK/);
});
