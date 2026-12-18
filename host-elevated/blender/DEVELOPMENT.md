# Blender integration

## Image passthrough

The serializer runs on Blender's main thread, uses `Image.save_render()` with the scene's PNG/JPEG/WebP output settings (PNG fallback for other formats), and reads and removes its temporary output internally.

Both the temporary launch script and the installed add-on register this adapter when bootstrapping a Python runtime. Older live bootstraps or installed add-ons need the corresponding update to gain image passthrough.

## Undo and Redo

Native ID-backed properties store the owner's session UID and RNA path, resolving live objects on every access; embedded shader trees resolve through their owning ID. Undo and Redo suspend drawing and callbacks during replacement of data.

## Native UI lifetime

The panel and its PropertyGroup are registered once per Blender process. `show()` changes the active control registry, not the registered classes or pointer properties. Existing custom slider slots are reused when the key, binding callbacks, scene and RNA metadata are unchanged. Changing a range, precision, label or binding creates a new native FloatProperty slot without deleting the previous one. The previous slot is immediately retired: any late native UI get returns zero and set does nothing, rather than dispatching to a different control. The active panel's title is drawn dynamically in its header. Group expansion state has its own persistent RNA slots.

`clear()` and file load retire the layout, not its native type. Native types and allocated slots remain until Blender exits, so this mechanism trades a small amount of process-lifetime RNA metadata per distinct schema revision for avoiding dangling UI references. It does not retain retired model callbacks. Agent code should use `show()` to publish a replacement, and not mutate RNA definitions or unregister the classes manually. Changing values with `set()` or reordering unchanged controls creates no new slider slots. A currently held slider whose schema changes may stop applying edits until released and dragged again; it must not edit a different binding.

Restart Blender to load changes to the adapter itself; the running native types are intentionally not hot-unregistered. The regular test suite exercises real RNA property reads/writes, stale slot access, scene reload and Undo/Redo in a separate background Blender process. Native interactive regression also requires a foreground Blender window (e.g. press a slider, change its range through Host, move/release, then drag the new slider).
