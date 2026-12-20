# GUI and desktop prerequisites

`host.gui` and `host.desktop` share one Windows desktop worker. Run Host in the interactive Windows session containing the target windows.

1. Install Bun for the Host account. Check `bun --version`. Host also accepts an absolute executable path in `HOST_BUN_BIN` or `BUN_BIN`.
2. Install the worker's own dependencies from the package root.

   ```powershell
   Push-Location host/automation/gui-worker
   try { bun install --frozen-lockfile } finally { Pop-Location }
   ```

3. Run `return await host.gui.status()` in a Host edit. A working worker reports its PID, Bun version and platform.

For `HOST_GUI_UNAVAILABLE`, check Windows support, Bun discovery and both `@bun-win32/user32` and `umbriel` under `host/automation/gui-worker/node_modules/`. Restart Host after changing its process environment. The root npm install does not populate this separate Bun package.
