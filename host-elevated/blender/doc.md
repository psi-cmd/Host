For local Blender, use `host-blender-py` if ready; otherwise:

```js
const blender = await host.elevated.load("blender");
await blender.open();
```

Then use `host.run({on:"host-blender-py"}, pythonSource)` or a raw bang cell. The Python namespace persists; Blender calls run on its main thread.

`install()` installs and enables the add-on for subsequent normal Blender launches; `open()` launches without a bootstrap script when the add-on is enabled. An existing unconnected Blender is not taken over: `open()` starts a separate connected instance if needed. Only one local Blender connects at a time; other instances wait until the owner releases. Windows local Blender; optional `exe` factory option overrides auto-discovery.
