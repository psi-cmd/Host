# Browser prerequisites

Applies to:

- `host.browser.launch({ engine: "camoufox" })`
- `host.browser.launch({ engine: "chrome" })`

For `HOST_BROWSER_UNAVAILABLE`, check the engine named in the error. If the failure came from an input action on an open page, skip to [Humanized input](#humanized-input). For an existing browser with a debugging port, use [CDP](cdp.md).

## Chrome engine

The Chrome engine uses the repository's `playwright-core` dependency together with an installed Google Chrome. It launches the system browser through Playwright's `channel: "chrome"`; no Playwright-managed Chromium download is required.

Its profiles are described under "Browser profiles" below.

## Camoufox

Camoufox runs natively on the Host machine. Required project packages:

- `camoufox-js`
- `playwright-core`

These are ordinary repository dependencies declared by the root `package.json`.

Required browser payload:

- A fetched Camoufox browser installation. The JavaScript package alone is not sufficient.
- By default Host expects it under the Camoufox cache rooted at `~/.cache/camoufox`; `CAMOUFOX_INSTALL_DIR` may override the install directory.
- Download it with `npm run browser:camoufox`, which runs `camoufox-js`'s fetch into the directory Host checks. Running `npx camoufox-js fetch` directly installs into a different per-user cache directory unless `CAMOUFOX_INSTALL_DIR` is set. Host does not fetch the browser automatically.
- Until it is installed, `host.browser.launch({ engine: "camoufox" })` fails with `HOST_BROWSER_UNAVAILABLE`, and capabilities that require the browser may report a missing dependency. Check `host.elevated.doc(name)`.

## Browser profiles

Both engines always launch a persistent profile, which Host creates on first use. Profiles belong to the Host deployment and live in its `.cache` (the Host directory, or `HOST_HOME`):

- Camoufox: `.cache/browser-profiles/camoufox/main`
- Chrome: `.cache/browser-profiles/chrome/main`

`userDataDir` (or `CAMOUFOX_USER_DATA_DIR` / `CHROME_USER_DATA_DIR`) selects another profile: a name or relative path is resolved under `.cache/browser-profiles/<engine>/`, and an absolute path or `~/...` is used as given. The Camoufox browser files (`~/.cache/camoufox`) are shared by every deployment and are not a profile.

Earlier versions kept the default profiles in `~/.cache/camoufox-profiles/main` and `~/.cache/chrome-profiles/main`. The first launch that finds no profile in the new location moves the old one there, so logins carry over; if the move fails (for example the profile is on another drive) Host keeps using the old location and logs why.

A Chrome or Edge started by hand for `host.cdp` uses whatever `--user-data-dir` it was started with (see [cdp.md](cdp.md)); Host never creates or moves that profile.

## Check the repair

Retry the requested launch with the same engine and profile. If it succeeds,
continue with the returned browser context. Keep it on `host.ns` if a later
edit needs it. See the [automation manual](../../skills/host/automation.md)
for profile reuse and cleanup.

## Humanized input

Host uses `@jwriter20/myuri` for humanized input. If a browser launches but a humanized action reports `HOST_BROWSER_UNAVAILABLE`, run `npm install` at the Host package root to restore the planner. Set `host.humanize = false` in the edit to use ordinary input when the planner is unavailable.
