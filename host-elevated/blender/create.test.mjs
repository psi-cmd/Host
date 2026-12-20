import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import create from "./create.mjs";

test("missing Blender installation and explicit executable give actionable errors", async (t) => {
  const old = process.env.ProgramFiles, oldExe = process.env.HOST_BLENDER_EXE;
  t.after(() => {
    if (old === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = old;
    if (oldExe === undefined) delete process.env.HOST_BLENDER_EXE; else process.env.HOST_BLENDER_EXE = oldExe;
  });
  process.env.ProgramFiles = fileURLToPath(new URL("./missing-programs", import.meta.url));
  delete process.env.HOST_BLENDER_EXE;
  const host = { profiles: { list: () => [] } };
  for (const exe of [undefined, process.env.ProgramFiles + "/blender.exe"]) {
    const blender = create({ host }, { exe });
    await assert.rejects(blender.open(), {
      code: "BLENDER_EXE_MISSING", message: /exe: absolutePath.*docs\/agent-setup\/capabilities\.md/,
    });
  }
});

test("HOST_BLENDER_EXE replaces the Program Files search, and an explicit exe wins over it", async (t) => {
  const oldExe = process.env.HOST_BLENDER_EXE;
  t.after(() => { if (oldExe === undefined) delete process.env.HOST_BLENDER_EXE; else process.env.HOST_BLENDER_EXE = oldExe; });
  const configured = fileURLToPath(new URL("./missing-programs/configured/blender.exe", import.meta.url));
  const explicit = fileURLToPath(new URL("./missing-programs/explicit/blender.exe", import.meta.url));
  process.env.HOST_BLENDER_EXE = configured;
  const host = { profiles: { list: () => [] } };
  await assert.rejects(create({ host }).open(), { code: "BLENDER_EXE_MISSING", details: { path: configured }, message: /HOST_BLENDER_EXE/ });
  await assert.rejects(create({ host }, { exe: explicit }).open(), { code: "BLENDER_EXE_MISSING", details: { path: explicit } });
});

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

test("Blender controls bind RNA properties and callbacks and replace or clear the UI", {skip: !process.env.BLENDER_TEST_EXE}, async () => {
  const adapter = fileURLToPath(new URL("./host_blender.py", import.meta.url));
  const script = [
    "import bpy, runpy",
    "controls = runpy.run_path(" + JSON.stringify(adapter) + ")['DesignControls']()",
    "camera = bpy.context.scene.camera.data",
    "state = {'scale': 1.0}",
    "groups = [controls.group('Camera', controls.prop(camera, 'lens', key='lens'), controls.slider('Scale', get=lambda: state['scale'], set=lambda v: state.update(scale=v), min=0, max=3, description='Scale the preview'))]",
    "controls.show('Test', groups)",
    "assert controls.values() == {'lens': camera.lens, 'Scale': 1.0}",
    "wm = bpy.context.window_manager",
    "slot = lambda key: next(i['rna_name'] for _,i in controls._walk(controls.groups) if i['key']==key)",
    "first_slot = slot('Scale')",
    "classes = tuple(controls.classes)",
    "setattr(wm.host_design_controls, first_slot, 2.0)",
    "assert state['scale'] == 2.0",
    "camera.lens = 70",
    "assert controls.values()['lens'] == 70",
    "catalog = controls.describe()",
    "assert catalog['title'] == 'Test' and catalog['visible']",
    "assert catalog['scene'] == bpy.context.scene.name",
    "lens, scale = catalog['controls']",
    "assert lens['group'] == 'Camera' and lens['key'] == 'lens' and lens['value'] == 70",
    "assert lens['binding']['datablock'] == camera.name and lens['binding']['path'] == 'lens'",
    "assert scale['description'] == 'Scale the preview' and scale['min'] == 0 and scale['max'] == 3 and scale['value'] == 2",
    "assert controls.set('Scale', 1.5) == 1.5 and getattr(wm.host_design_controls, first_slot) == 1.5",
    "assert controls.set('lens', 65) == 65 and camera.lens == 65",
    "try:",
    "    controls.set('Scale', 4)",
    "except ValueError:",
    "    pass",
    "else:",
    "    raise AssertionError('Out-of-range slider accepted')",
    "try:",
    "    controls.set('missing', 1)",
    "except KeyError:",
    "    pass",
    "else:",
    "    raise AssertionError('Unknown key accepted')",
    "assert controls.set('Scale', 2) == 2 and controls.set('lens', 70) == 70",
    "mat = bpy.data.materials.new('Control Test Material')",
    "mat.use_nodes = True",
    "socket = mat.node_tree.nodes.get('Principled BSDF').inputs['Roughness']",
    "controls.show('Material binding', [controls.group('Material', controls.prop(socket, 'default_value', key='roughness'))])",
    "binding = controls.describe()['controls'][0]['binding']",
    "assert binding['owner'] == mat.name and binding['owner_type'] == 'Material'",
    "assert binding['path'] == socket.path_from_id('default_value')",
    "assert abs(controls.set('roughness', 0.25) - 0.25) < 1e-6",
    "controls.show('Test', groups)",
    "controls.hide()",
    "assert not controls.visible and controls.values()['Scale'] == 2",
    "assert not controls.describe()['visible'] and len(controls.describe()['controls']) == 2",
    "controls.show('Replacement', groups)",
    "assert controls.visible and tuple(controls.classes) == classes",
    "assert controls.describe()['title'] == 'Replacement'",
    "from types import SimpleNamespace",
    "def rendered(ctx): return ctx.space_data.shading.type == 'RENDERED'",
    "def cycles(ctx): return ctx.scene.render.engine == 'CYCLES'",
    "conditional = [controls.group('Always', controls.prop(camera, 'lens', key='lens')), controls.group('Render', controls.prop(bpy.context.scene.render, 'engine', key='engine'), controls.slider('Scale', get=lambda: state['scale'], set=lambda v: state.update(scale=v), min=0, max=3, when=cycles), when=rendered, placement='after_preview'), controls.group('Empty', controls.prop(camera, 'lens', key='hidden', when=lambda ctx: False), placement='after_preview')]",
    "controls.show('Conditional', conditional, workspace=False)",
    "rows = {row['key']: row for row in controls.describe()['controls']}",
    "assert rows['Scale']['group_path'] == ['Preview & Rendering', 'Render'] and rows['Scale']['group_when'] == 'rendered' and rows['Scale']['when'] == 'cycles'",
    "assert controls.set('Scale', 2) == 2 and controls.values()['hidden'] == 70",
    "events = []",
    "class Layout:",
    "    def box(self): return self",
    "    def row(self, **kw): return self",
    "    def column(self, **kw): return self",
    "    def separator(self): pass",
    "    def panel(self, idname, *, default_closed=False): return self, None if default_closed else self",
    "    def label(self, *, text, **kw): events.append(text)",
    "    def prop(self, target, prop, **kw): events.append(kw.get('text', prop))",
    "events.clear()",
    "panel = controls.classes[-1]",
    "fake = SimpleNamespace(layout=Layout())",
    "ctx = SimpleNamespace(window_manager=wm, scene=bpy.context.scene, space_data=SimpleNamespace(shading=SimpleNamespace(type='MATERIAL')))",
    "panel.draw(fake, ctx)",
    "assert events == ['Always', 'Focal Length', 'Preview & Rendering', '', 'Preview mode'], events",
    "events.clear()",
    "ctx.space_data.shading.type = 'RENDERED'",
    "ctx.scene.render.engine = 'CYCLES'",
    "panel.draw(fake, ctx)",
    "assert events == ['Always', 'Focal Length', 'Preview & Rendering', '', 'Preview mode', '', 'Render', 'Engine', slot('Scale')], events",
    "events.clear()",
    "ctx.scene.render.engine = 'BLENDER_EEVEE'",
    "panel.draw(fake, ctx)",
    "assert events == ['Always', 'Focal Length', 'Preview & Rendering', '', 'Preview mode', '', 'Render', 'Engine'], events",
    "events.clear()",
    "controls.show('Icons', [controls.group('Geometry', controls.prop(camera, 'lens', key='lens', icon='CAMERA_DATA'), controls.slider('Scale', get=lambda: state['scale'], set=lambda v: state.update(scale=v), min=0, max=3, icon=1234), icon='MESH_DATA')], workspace=False)",
    "rows = controls.describe()['controls']",
    "assert rows[0]['group_icon'] == 'MESH_DATA' and rows[0]['icon'] == 'CAMERA_DATA' and rows[1]['icon'] == 1234",
    "class IconLayout(Layout):",
    "    def row(self, **kw): return self",
    "    def label(self, *, text, **kw): events.append((text, kw))",
    "controls.classes[-1].draw(SimpleNamespace(layout=IconLayout()), ctx)",
    "assert events == [('Geometry', {'icon':'MESH_DATA'}), ('', {'icon':'CAMERA_DATA'}), 'Focal Length', ('', {'icon_value':1234}), slot('Scale')], events",
    "events.clear()",
    "controls.show('Collapse', [controls.group('Closed', controls.prop(camera, 'lens', key='lens'), default_closed=True), controls.group('Fixed', controls.slider('Scale', get=lambda: state['scale'], set=lambda v: state.update(scale=v), min=0, max=3), collapsible=False)], workspace=False)",
    "controls.classes[-1].draw(SimpleNamespace(layout=Layout()), ctx)",
    "assert events == ['Closed', 'Fixed', slot('Scale')], events",
    "assert controls.values()['lens'] == 70",
    "assert controls.describe()['controls'][0]['default_closed'] and not controls.describe()['controls'][1]['collapsible']",
    "events.clear()",
    "controls.show('Nested', [controls.group('Parent', controls.group('Child', controls.group('Grandchild', controls.prop(camera, 'lens', key='lens')), default_closed=True), icon='MESH_DATA')], workspace=False)",
    "assert controls.describe()['controls'][0]['group_path'] == ['Parent', 'Child', 'Grandchild']",
    "assert controls.set('lens', 71) == 71",
    "controls.classes[-1].draw(SimpleNamespace(layout=Layout()), ctx)",
    "assert events == ['Parent', '', 'Child'], events",
    "events.clear()",
    "setattr(wm.host_design_controls, controls.groups[0]['items'][0]['_open_rna'], True)",
    "controls.classes[-1].draw(SimpleNamespace(layout=Layout()), ctx)",
    "assert events == ['Parent', '', 'Child', '', 'Grandchild', 'Focal Length'], events",
    "assert controls.set('lens', 70) == 70",
    "events.clear()",
    "controls.show('Spaces', [controls.group('Mixed', controls.space(), controls.prop(camera, 'lens', key='lens'), controls.space(0.4), controls.prop(camera, 'lens', key='hidden', when=lambda ctx: False), controls.space(0.8), controls.slider('Scale', get=lambda: state['scale'], set=lambda v: state.update(scale=v), min=0, max=3), controls.space()), controls.group('Empty', controls.space())], workspace=False)",
    "class SpaceLayout(Layout):",
    "    def column(self, *, align=False):",
    "        if align: events.append('aligned run')",
    "        return self",
    "    def separator(self, **kw):",
    "        if 'factor' in kw: events.append(('space', kw['factor']))",
    "controls.classes[-1].draw(SimpleNamespace(layout=SpaceLayout()), ctx)",
    "assert events == ['Mixed', 'aligned run', 'Focal Length', ('space', 0.8), 'aligned run', slot('Scale')], events",
    "assert set(controls.values()) == {'lens', 'hidden', 'Scale'} and len(controls.describe()['controls']) == 3",
    "assert controls.set('Scale', 2) == 2",
    "old_name = slot('Scale'); old_rna = wm.host_design_controls",
    "changed = [controls.group('Updated', controls.slider('Scale', get=lambda: state['scale'], set=lambda v: state.update(scale=v), min=-5,max=5))]",
    "controls.show('Updated', changed, workspace=False)",
    "new_name = slot('Scale')",
    "assert new_name != old_name and tuple(controls.classes)==classes",
    "assert wm.host_design_controls.bl_rna.properties[new_name].hard_min == -5 and wm.host_design_controls.bl_rna.properties[new_name].hard_max == 5",
    "setattr(old_rna, old_name, 1.0); assert state['scale']==2",
    "setattr(wm.host_design_controls, new_name, 4.0); assert state['scale']==4",
    "controls.show('Reordered', changed, workspace=False)",
    "assert slot('Scale') == new_name and tuple(controls.classes)==classes",
    "controls.set('Scale',2)",
    "controls.clear()",
    "setattr(old_rna, new_name, 3.0); assert state['scale']==2",
    "assert controls.values() == {} and hasattr(bpy.types.WindowManager, 'host_design_controls') and tuple(controls.classes)==classes",
    "assert controls.describe()['controls'] == [] and controls.describe()['title'] is None",
    "assert camera.lens == 70 and state['scale'] == 2",
    "bpy.context.preferences.edit.use_global_undo = True",
    "bpy.context.scene['test_param'] = 1.0",
    "controls.show('Undo', [controls.group('Undo', controls.prop(camera, 'lens', key='lens'), controls.slider('Custom', key='custom', get=lambda: bpy.context.scene['test_param'], set=lambda v: bpy.context.scene.__setitem__('test_param', v), min=0, max=10))], workspace=False, undo_safe_callbacks=True)",
    "assert bpy.ops.ed.undo_push(message='initial') == {'FINISHED'}",
    "controls.set('lens', 80); controls.set('custom', 2)",
    "assert bpy.ops.ed.undo_push(message='change') == {'FINISHED'}",
    "assert bpy.ops.ed.undo() == {'FINISHED'}",
    "assert controls.values() == {'lens': 70.0, 'custom': 1.0} and controls.visible",
    "assert bpy.ops.ed.redo() == {'FINISHED'}",
    "assert controls.values() == {'lens': 80.0, 'custom': 2.0} and controls.visible",
    "controls.clear()",
    "camera = bpy.data.cameras.get('Camera') or bpy.context.scene.camera.data",
    "controls.show('Legacy', [controls.group('Legacy', controls.prop(camera, 'lens', key='lens'), controls.slider('Unsafe', key='unsafe', get=lambda: state['scale'], set=lambda v: state.update(scale=v), min=0, max=3))], workspace=False)",
    "assert bpy.ops.ed.undo_push(message='legacy before') == {'FINISHED'}",
    "controls.set('lens', 90)",
    "assert bpy.ops.ed.undo_push(message='legacy after') == {'FINISHED'}",
    "assert bpy.ops.ed.undo() == {'FINISHED'}",
    "assert controls.values() == {'lens': 80.0, 'unsafe': None} and controls.visible",
    "assert 'rebinding' in controls.describe()['controls'][1]['error']",
    "controls.clear()",
    "import tempfile",
    "from pathlib import Path",
    "with tempfile.TemporaryDirectory() as directory:",
    "    path=str(Path(directory)/'lifecycle.blend')",
    "    controls.show('Before file load',[controls.group('G',controls.slider('Scale',get=lambda:state['scale'],set=lambda v:state.update(scale=v),min=0,max=3))],workspace=False)",
    "    retired=slot('Scale')",
    "    bpy.ops.wm.save_as_mainfile(filepath=path)",
    "    bpy.ops.wm.open_mainfile(filepath=path)",
    "    assert not controls.visible and controls.values()=={} and tuple(controls.classes)==classes",
    "    assert controls.load_handler in bpy.app.handlers.load_pre",
    "    controls.show('After file load',[controls.group('G',controls.prop(bpy.context.scene.camera.data,'lens',key='lens'),controls.slider('Scale',get=lambda:state['scale'],set=lambda v:state.update(scale=v),min=0,max=3))],workspace=False)",
    "    assert slot('Scale')!=retired and tuple(controls.classes)==classes",
    "    setattr(bpy.context.window_manager.host_design_controls,retired,1.0);assert state['scale']==2",
    "    controls.clear()",
    "print('HOST_BLENDER_CONTROLS_OK')",
  ].join("\n");
  const {stdout} = await promisify(execFile)(process.env.BLENDER_TEST_EXE, [
    "--background", "--factory-startup", "--python-exit-code", "1", "--python-expr", script,
  ], {timeout:30000, windowsHide:true});
  assert.match(stdout, /HOST_BLENDER_CONTROLS_OK/);
});
