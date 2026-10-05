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

## Camoufox Windows backend

The Windows backend is the default when `CAMOUFOX_BACKEND` is unset or set to `windows`.

Required project packages:

- `camoufox-js`
- `playwright-core`

These are ordinary repository dependencies declared by the root `package.json`.

Required browser payload:

- A fetched Camoufox browser installation. The JavaScript package alone is not sufficient.
- By default Host expects it under the Camoufox cache rooted at `~/.cache/camoufox`; `CAMOUFOX_INSTALL_DIR` may override the install directory.
- `camoufox-js` provides the browser-fetch operation. Host does not fetch the browser automatically.

## WSL backend

The WSL backend is selected with `CAMOUFOX_BACKEND=wsl` or `CAMOUFOX_BACKEND=linux`.

In addition to a Camoufox browser installation inside the selected WSL distro, the current WSL launcher expects Linux-side Node modules under:

- `~/.cache/host-camoufox-node/node_modules/camoufox-js`
- `~/.cache/host-camoufox-node/node_modules/playwright-core`

The selected distro and user come from `CAMOUFOX_WSL_DISTRO` and `CAMOUFOX_WSL_USER` respectively.

## Runtime behavior

Once the relevant prerequisites are present, `host.browser.launch({ engine: "camoufox" })` should become usable without changing the Host API. Installing or fetching Camoufox is deliberately not a Host startup action.
