# Host browser and desktop automation

`host.cdp.list/attach/newPage` provides native Chrome DevTools handles. Closing a handle does not close its tab; use `Page.close` or `Target.closeTarget` to destroy the target.

`host.browser.launch({ engine: "camoufox"|"chrome", headless? })` returns native Playwright objects and defaults headless unless a visible window is requested. `chrome` uses the installed Google Chrome through Playwright's `channel: "chrome"`; `camoufox` uses the separately fetched Camoufox browser payload. Retain the root browser when persistence matters.

`host.desktop` is the browser-like Windows computer-use surface. `process(...).window(...)` returns a lazy window object; `click/type/key/scroll/screenshot/dispatch` may use Umbriel semantic, posted-message, visual, and physical fallbacks.

`host.gui` is the mechanism-level Windows GUI surface. Window objects are lazy identity descriptions re-resolved on every operation, not cached HWNDs. Final 0 matches fail absent; multiple matches fail `ambiguous_target`. Use `uia.inspect`/`ui(selector)`, `post.*`, `physical.*`, `capture({via:"printWindow"|"wgc"})`, or `raw.postMessage` when that exact mechanism matters. It never silently changes mechanism or reports message delivery as verified semantic success.

Optional local prerequisites are documented under `host/bootstrap/`. For the GUI worker, run `bun install` under `host/gui-worker/`; `HOST_BUN_BIN` selects a non-PATH Bun executable.
