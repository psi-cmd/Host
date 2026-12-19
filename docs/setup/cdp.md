# CDP prerequisites

Applies to:

- `host.cdp.list`, `host.cdp.attach`, `host.cdp.newPage`
- `npm run secrets:chrome` and `npm run secrets:youtube` (`scripts/deploy/export-browser-secrets.mjs`)

`host.cdp` never starts a browser. It attaches to a Chromium-based browser (Chrome, Edge) that is already running with remote debugging enabled, on `http://127.0.0.1:<CDP_PORT>` (default port 9222). When nothing listens there, calls fail with `HOST_CDP_UNAVAILABLE`.

If you only need a scriptable Chrome, `host.browser.launch({ engine: "chrome" })` needs none of this: it starts the installed Chrome through Playwright with its own profile, and `context.newCDPSession(page)` gives raw protocol access.

## Starting a debug browser

Remote debugging needs its own profile directory: current Chrome versions refuse `--remote-debugging-port` on the default profile. Choose a directory once and keep using it, because sign-ins live in that profile.

Chrome on Windows:

```powershell
& "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="$env:USERPROFILE\.cache\chrome-cdp"
```

Edge on Windows:

```powershell
& "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222 --user-data-dir="$env:USERPROFILE\.cache\edge-cdp"
```

Sign in to the sites you need in that window. To use another port, start the browser with it and set `CDP_PORT` for Host, or pass `port` to the `host.cdp` call. An explicit `httpUrl` overrides the port. See `host.doc("automation")` for target selectors.

The debugging port gives full control of that browser profile to any local process. It listens on 127.0.0.1 only; do not forward it to other machines.

## Exporting site cookies to secrets.env

Some capabilities read cookies from `secrets.env` instead of a browser (`BILIBILI_SESSDATA` / `BILIBILI_COOKIE` for bilibili-observer, `YOUTUBE_COOKIE` for youtube-observer). With the debug browser running and signed in:

- `npm run secrets:chrome` copies the Bilibili cookies from it into `secrets.env`.
- `npm run secrets:youtube` opens a separate temporary YouTube window in that browser, waits while you sign in there, and saves that frozen session as `YOUTUBE_COOKIE`. A dedicated session is used because YouTube rotates cookies in a browser you keep using.

Pass `--dry-run` after the npm argument separator, for example `npm run secrets:chrome -- --dry-run`, to see which keys would change without writing. You can also set these keys in `secrets.env` by hand from your browser's developer tools.
