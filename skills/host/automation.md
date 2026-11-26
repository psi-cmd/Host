# Host browser and desktop automation

`host.cdp.list/attach/newPage` provides native Chrome DevTools handles. To destroy a target, send `Page.close` or `Target.closeTarget`.

`host.browser.launch({ engine: "camoufox"|"chrome", headless? })` returns native Playwright objects. `chrome` uses the installed Google Chrome through Playwright's `channel: "chrome"`; `camoufox` uses the separately fetched Camoufox browser payload.

`host.desktop` is the browser-like Windows computer-use surface. `process(...).window(...)` returns a lazy window object; `click/type/key/scroll/screenshot/dispatch` may use Umbriel semantic, posted-message, visual, and physical fallbacks.

`host.gui` is the mechanism-level Windows GUI surface. Window objects are lazy identity descriptions re-resolved on every operation, not cached HWNDs. Final 0 matches fail absent; multiple matches fail `ambiguous_target`. Use `uia.inspect`/`ui(selector)`, `post.*`, `physical.*`, `capture({via:"printWindow"|"wgc"})`, or `raw.postMessage` when that exact mechanism matters.

Optional local prerequisites are documented under `host/bootstrap/`. For the GUI worker, run `bun install` under `host/gui-worker/`; `HOST_BUN_BIN` selects a non-PATH Bun executable.
