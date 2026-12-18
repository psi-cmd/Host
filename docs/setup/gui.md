# GUI and desktop prerequisites

Applies to:

- `host.gui`
- `host.desktop`

These APIs use the worker in `host/automation/gui-worker/`. They are optional and must not prevent the base Host runtime from starting.

Required local runtime:

- Bun, available either through `HOST_BUN_BIN`, `BUN_BIN`, the conventional per-user Bun location, or `PATH`.

Required worker packages:

- `@bun-win32/user32` at the version declared by `host/automation/gui-worker/package.json`.
- `umbriel` at the version declared by `host/automation/gui-worker/package.json`.

The worker dependencies belong under `host/automation/gui-worker/node_modules/`. Host currently uses `host/automation/gui-worker/node_modules/umbriel/package.json` as the dependency-presence marker before launching the worker.

Platform expectation:

- The current GUI worker targets Windows desktop automation.

Once these prerequisites are present, `host.gui` and `host.desktop` should become usable without changing the Host API. A Host restart may be useful after changing machine-level runtime discovery such as `PATH`, but the bootstrap documentation itself does not imply an installation mechanism.
