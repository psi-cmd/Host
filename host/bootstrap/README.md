# Optional Host bootstrap prerequisites

The base Host runtime should remain usable with only its core command, console, and file capabilities. Optional capabilities may depend on additional machine-local tools or packages.

This directory documents those prerequisites. It is descriptive only: these files are not installers, bootstrap scripts, or an additional Host API. When an optional capability cannot start because a prerequisite is missing, its error should point to the relevant document here so an agent can inspect the requirements and use the already-available Host primitives to satisfy them when appropriate.

Current documents:

- `gui.md` — prerequisites for `host.gui` and `host.desktop`.
- `browser.md` — prerequisites for `host.browser` / Camoufox.
- `cdp.md` — a debug-mode Chrome or Edge for `host.cdp` and the cookie export scripts.
