# Browser prerequisites

Applies to:

- `host.browser.launch({ engine: "camoufox" })`
- `host.browser.launch({ engine: "chrome" })`

`host.browser` is optional. Missing browser prerequisites must not prevent the base Host runtime from starting.

## Chrome engine

The Chrome engine uses the repository's `playwright-core` dependency together with an installed Google Chrome. It launches the system browser through Playwright's `channel: "chrome"`; no Playwright-managed Chromium download is required.

Its default persistent profile is:

- `~/.cache/chrome-profiles/main`

An explicit `user_data_dir` / `userDataDir`, or `CHROME_USER_DATA_DIR`, overrides that profile location.

## Camoufox

Camoufox runs natively on the Host machine. Required project packages:

- `camoufox-js`
- `playwright-core`

These are ordinary repository dependencies declared by the root `package.json`.

Required browser payload:

- A fetched Camoufox browser installation. The JavaScript package alone is not sufficient.
- By default Host expects it under the Camoufox cache rooted at `~/.cache/camoufox`; `CAMOUFOX_INSTALL_DIR` may override the install directory.
- Download it with `npm run browser:camoufox`, which runs `camoufox-js`'s fetch into the directory Host checks. Running `npx camoufox-js fetch` directly installs into a different per-user cache directory unless `CAMOUFOX_INSTALL_DIR` is set. Host does not fetch the browser automatically.
- Until it is installed, `host.browser.launch({ engine: "camoufox" })` fails with `HOST_BROWSER_UNAVAILABLE`, and the `doi-article` and `scholar-lab` capabilities are listed with `ready: false`.

## Runtime behavior

Once the relevant prerequisites are present, `host.browser.launch({ engine: "camoufox" })` should become usable without changing the Host API. Installing or fetching Camoufox is deliberately not a Host startup action.
