For local Blender, use `host-blender-py` if ready; otherwise:

```js
const blender = await host.elevated.load("blender");
await blender.open();
```

Then use `host.run({on:"host-blender-py"}, pythonSource)` or a raw bang cell. The Python namespace persists; Blender calls run on its main thread.

### Image passthrough

The Blender bootstrap registers a serializer for `bpy.types.Image` using the generic Python HostLink serializer API (see `host.doc("profiles")`). Return the native image directly as the final expression:

~~~
! host-blender-py run r
bpy.data.images["Render Result"]
! <EOF>
return await host.observe.image(r.value);
~~~

The same applies to other `bpy.data.images` entries, including images nested in a returned dictionary. The serializer runs on Blender's main thread, uses `Image.save_render()` with the scene's PNG/JPEG/WebP output settings (PNG fallback for other formats), and reads and removes its temporary output internally. No manual file export or base64 conversion is needed. The result is a JS image value, not an automatic observation.

Both the temporary launch script and the installed add-on register this adapter when bootstrapping a Python runtime. Older live bootstraps or installed add-ons need the corresponding update to gain image passthrough.

### Design controls

The Blender bootstrap exposes a Python object named `controls`. Define a native RNA property binding or a custom numerical dimension with getter/setter callbacks, then show the panel:

~~~python
controls.show("Design Parameters", [
    controls.group("Camera",
        controls.prop(bpy.context.scene.camera.data, "ortho_scale",
                      label="Framing", key="framing")),
    controls.group("Geometry",
        controls.slider("Spacing", get=get_spacing, set=set_spacing,
                        min=-0.35, max=0.8, key="spacing",
                        description="Radial separation of the modules"))
])
~~~

The example assumes an orthographic camera and scene-specific `get_spacing()`/`set_spacing(value)` functions supplied by the caller. The UI is native Blender; no Host round trip occurs when a user adjusts a parameter. Callback getters must be fast and side-effect free; setters receive a float and should update the scene directly on the UI thread. Direct RNA properties retain Blender's native property controls; pass `slider=True` where useful. Optional `key` (default: label) identifies each control in `controls.values()`; keys must be unique.

`show(title, groups, preview="MATERIAL", workspace=True)` creates or reuses the Host Design workspace by duplicating the current layout, opens the Design tab in the 3D Viewport sidebar (select it manually if Blender does not allow automatic activation), and enables live material preview with the scene lights/world. If there is a camera, it uses camera view. Other preview modes are `SOLID`, `RENDERED` and `WIREFRAME`; a preview selector can be added as an ordinary property binding. This does not change the scene's final render engine. Pass `workspace=False` to register the panel without changing the current workspace or viewport.

### Visual spacing

Insert `controls.space(factor=0.6, when=None)` between related runs of controls inside any group. It starts a new native aligned column after a vertical gap, so neighboring sliders in each run share Blender's rounded block appearance without introducing another header or hierarchy level. Factor is in Blender separator units and must be positive. Spacers have no key, binding or value; they are omitted from `values()`, `set()` and the flat control catalog. Leading/trailing spaces disappear, and adjacent spaces left by conditional hiding merge using the largest factor. A group with only visible spaces is omitted.

~~~python
controls.group("Lighting",
    controls.prop(light, "energy", key="energy"),
    controls.space(),
    controls.slider("Highlight position", get=get_position, set=set_position,
                    min=-2, max=2),
    controls.slider("Highlight width", get=get_width, set=set_width,
                    min=0.1, max=2))
~~~

### Conditional layout

Groups are collapsible by default, using Blender's native region-local panel state. Click the heading arrow to expand or collapse; controls are indented under the heading. Use `default_closed=True` to start a group collapsed on first display, or `collapsible=False` for a fixed group. Collapse affects drawing only, not bindings or values. Root native region state is retained while the panel identifier (group order and label) stays unchanged; nested expansion state belongs to the registered runtime panel. The catalog reports `collapsible` and `default_closed`, not the live region-specific state.

Groups, native properties and sliders also accept `icon`: a Blender built-in icon identifier (such as `"LIGHT"`), or a positive custom `icon_value` registered with Blender (for example via `bpy.utils.previews` or `bpy.app.icons`). Group icons precede the heading; item icons occupy a compact cell before the native control. The caller owns custom icon resources and must keep them alive while the panel uses them, then release them when no longer used. The catalog exposes `group_icon` and `icon` where set.

Groups, native property bindings and sliders accept an optional `when(context)` predicate. It is evaluated against the actual viewport draw context on every redraw; return a truthy value to show the group or item. Predicates must be fast and side-effect free. An item is shown only if both its own predicate and its group's predicate pass. Empty groups are omitted.

Groups may contain other groups and controls in any order. Each ancestor's `when(context)` condition applies to all its descendants. A nested group is indented and has its own expandable header. Root groups use native region-local panel state; nested groups use runtime boolean state. The initial value is set by `default_closed`. For example:

~~~python
scene = bpy.context.scene
view = next(a.spaces.active for a in bpy.context.screen.areas
            if a.type == "VIEW_3D")
def rendered(ctx):
    return ctx.space_data.shading.type == "RENDERED"

def cycles(ctx):
    return ctx.scene.render.engine == "CYCLES"

controls.show("Render Parameters", [
    controls.group("Preview & Rendering",
        controls.prop(view.shading, "type", label="Preview mode",
                      key="preview_mode", icon="SHADING_RENDERED",
                      context_target=lambda ctx: ctx.space_data.shading),
        controls.group("Engine",
            controls.prop(scene.render, "engine", key="engine"),
            when=rendered),
        controls.group("Sampling",
            controls.prop(scene.cycles, "preview_samples", key="samples"),
            when=lambda ctx: rendered(ctx) and cycles(ctx),
            default_closed=True),
        icon="RENDER_STILL")
], preview="RENDERED")
~~~

The optional `context_target(context)` on a native property resolves its draw-time target (for example the current viewport's shading). The explicit target remains the binding for programmatic `values()` and `set()`. The `preview` argument to `show()` only initializes the workspace shading; it does not inject a control. Legacy top-level `placement="after_preview"` groups are migrated into an ordinary Preview & Rendering group with a viewport property for compatibility; new panels should use explicit nested groups instead.

Visibility only affects drawing: hidden bindings retain their values and remain accessible through `values()`, `set()` and `describe()`. The flat catalog includes `group_path`, ancestor predicate names, and immediate `group_when` / `when` predicate names. Predicates are not serialized and are not evaluated by `describe()`, since visibility may differ between viewports.

Controls belong to the Blender runtime, not the Host flow. On handoff, inspect `controls.describe()` before replacing an existing panel. It returns the title, visibility, scene, workspace and an ordered flat list of controls with group, key, label, type, description and current value. Sliders include range, precision and callback names; native properties include datablock name/type, RNA path/type, readonly state and numeric bounds where applicable. For embedded shader or compositor node trees, the binding also identifies the owning material, world, light or scene when found. Optional `description` documents the design meaning of a control (defaults to RNA description for native properties). Callback names are identifiers, not a reconstruction of their behavior. Failed reads are reported on the corresponding catalog entry.

~~~python
controls.describe()
controls.values()
controls.set("spacing", 0.2)
~~~

`controls.values()` reads the current bound values as a dictionary. `controls.set(key, value)` changes an existing binding using its original setter or native RNA assignment, and returns the effective value; unknown keys and out-of-range custom slider values raise errors. Native properties follow Blender's own assignment rules. The catalog uses a flat list with group labels to fit HostLink's bounded object projection; inspect `controls.describe()["controls"]` or a slice in Python for very large catalogs.

`controls.hide()` hides the panel but retains its definitions; `controls.clear()` hides the panel and retires its bindings without reverting parameter changes. Repeated `show()` publishes new definitions to the same native panel instead of adding another panel or workspace. Control definitions and callbacks are runtime-only and are cleared when opening a new blend file; the workspace layout and edited scene parameters may be saved by the user in the blend file. Use a fresh bootstrap (or explicitly load the updated helper into an existing Python runtime) if `controls` is not available.

Only call `install()` if the user wants persistent automatic Host connection when they launch Blender normally. It writes the add-on into Blender's user scripts/addons directory, enables it, and saves user preferences. It does not attach an already-running unconnected Blender. `open()` does not install or enable the add-on; it launches without a bootstrap script when the add-on is already enabled, otherwise with a temporary bootstrap script. An existing unconnected Blender is not taken over: `open()` starts a separate connected instance if needed. Only one local Blender connects at a time; other instances wait until the owner releases. Windows local Blender; optional `exe` factory option overrides auto-discovery.

### Undo and Redo

Native ID-backed properties store the owner's session UID and RNA path, resolving live objects on every access; embedded shader trees resolve through their owning ID. Undo and Redo suspend drawing and callbacks during replacement of data. Deleted targets are unavailable until their identity returns. Unavailable controls report null in values() and an error in describe(). Arbitrary callback closures cannot be rewritten safely: after Undo/Redo they remain unavailable (including callback-conditioned groups) unless the panel explicitly opts in with `show(..., undo_safe_callbacks=True)`. Opt in only if every getter, setter, predicate and context_target resolves fresh Blender data at invocation time, never captures an RNA instance, and stores mutable model parameters in undo-managed Blender data rather than Python dictionaries. Native UI undo granularity depends on Blender's operator/property behavior; the helper does not inject undo steps. Publishing fresh definitions with `show()` resets the callback epoch; do not reuse closures with stale RNA references. The panel definition itself remains runtime-only.


### Native UI lifetime

The panel and its PropertyGroup are registered once per Blender process. `show()` changes the active control registry, not the registered classes or pointer properties. Existing custom slider slots are reused when the key, binding callbacks, scene and RNA metadata are unchanged. Changing a range, precision, label or binding creates a new native FloatProperty slot without deleting the previous one. The previous slot is immediately retired: any late native UI get returns zero and set does nothing, rather than dispatching to a different control. The active panel's title is drawn dynamically in its header. Group expansion state has its own persistent RNA slots.

`clear()` and file load retire the layout, not its native type. Native types and allocated slots remain until Blender exits, so this mechanism trades a small amount of process-lifetime RNA metadata per distinct schema revision for avoiding dangling UI references. It does not retain retired model callbacks. Agent code should use `show()` to publish a replacement, and not mutate RNA definitions or unregister the classes manually. Changing values with `set()` or reordering unchanged controls creates no new slider slots. A currently held slider whose schema changes may stop applying edits until released and dragged again; it must not edit a different binding.

Restart Blender to load changes to the adapter itself; the running native types are intentionally not hot-unregistered. The regular test suite exercises real RNA property reads/writes, stale slot access, scene reload and Undo/Redo in a separate background Blender process. Native interactive regression also requires a foreground Blender window (e.g. press a slider, change its range through Host, move/release, then drag the new slider).
