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

Only call `install()` if the user wants persistent automatic Host connection when they launch Blender normally. It writes the add-on into Blender's user scripts/addons directory, enables it, and saves user preferences. It does not attach an already-running unconnected Blender. `open()` does not install or enable the add-on; it launches without a bootstrap script when the add-on is already enabled, otherwise with a temporary bootstrap script. An existing unconnected Blender is not taken over: `open()` starts a separate connected instance if needed. Only one local Blender connects at a time; other instances wait until the owner releases. Windows local Blender; optional `exe` factory option overrides auto-discovery.
