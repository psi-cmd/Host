For local Blender, use `host-blender-py` if ready; otherwise:

```js
const blender = await host.elevated.load("blender");
await blender.open();
```

Then use `host.run({on:"host-blender-py"}, pythonSource)` or a raw bang cell. The Python namespace persists; Blender calls run on its main thread.

Return a `bpy.types.Image` (including `bpy.data.images["Render Result"]`) as the final Python expression, then pass `r.value` to `host.observe.image()`. The Blender adapter encodes it automatically; no manual file handling is needed.

Only call `install()` if the user wants persistent automatic Host connection when they launch Blender normally. It writes the add-on into Blender's user scripts/addons directory, enables it, and saves user preferences. It does not attach an already-running unconnected Blender. `open()` does not install or enable the add-on; it launches without a bootstrap script when the add-on is already enabled, otherwise with a temporary bootstrap script. An existing unconnected Blender is not taken over: `open()` starts a separate connected instance if needed. Only one local Blender connects at a time; other instances wait until the owner releases. Windows local Blender; optional `exe` factory option overrides auto-discovery.
