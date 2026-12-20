# Host browser{{#host_gui}} and desktop{{/host_gui}} automation

## Choose the surface

{{#host_gui}}- Native Windows UI: use host.gui for explicit window discovery, UI Automation, posted messages, physical input and capture; use host.desktop for goal-oriented actions with fallback mechanisms.
{{/host_gui}}- Browser pages: use host.cdp.list/attach/newPage for native Chrome DevTools handles, or host.browser.launch({ engine: "camoufox"|"chrome", headless? }) for native Playwright objects. To destroy a CDP target, send Page.close or Target.closeTarget. Chrome uses the installed Google Chrome through Playwright's channel: "chrome"; Camoufox uses its separately fetched browser payload.
- Prefer application APIs for application data and model operations rather than simulating UI.

## Browser profiles and headless mode

`host.browser.launch` keeps one live browser per engine and profile directory (`userDataDir`). A profile holds the browser's cookies and logins and persists across launches and Host restarts. Without `userDataDir` the engine's shared `main` profile is used; capabilities and flows that use it share its logins, so keep it unless the user asks for a separate identity. A name or relative path such as `userDataDir: "work"` selects a named profile of that engine in the Host deployment's `.cache/browser-profiles/<engine>/`; an absolute path or `~/...` is used as given. A second launch of the same profile returns a `shared` handle on that browser.

A profile runs either headless or headed. Launching it in the other mode throws unless you choose:

- `switchMode: true` restarts that browser in place in the requested mode. Use it to let a person sign in or watch: `host.ns.web = await host.browser.launch({ engine: "camoufox", headless: false, switchMode: true })`, open the sign-in page, wait for the person, then `await host.ns.web.setHeadless(true)`.
- `reuseExistingMode: true` shares the browser in the mode it already has.
- A different `userDataDir` starts a separate browser, which does not share the profile's logins.

A restart keeps every handle on that profile valid, including handles held by loaded capabilities. `browser`, `context`, `newPage()` and `pages()` follow the new process. Operations that fail because the restart closed their Playwright target carry `HOST_BROWSER_RESTARTED`. Open a new page from the same handle and redo the step. `handle.generation` increases with each restart. `handle.restart()` restarts in the current mode, and `restartIfNoPages: true` on launch restarts only when the browser has no open pages. If the browser process dies, the next `newPage()` or launch restarts it in place.

## Attach to an existing CDP target

Use `host.cdp.list({port?, httpUrl?})` to discover targets on a running DevTools endpoint. The connection options also apply to `attach` and `newPage`. See [CDP prerequisites](../../docs/agent-setup/cdp.md) for endpoint setup.

- `host.cdp.attach({pageId: target.id})` selects a target by its ID from `list()`. `id` is an alias for `pageId`. An ID takes precedence over the other selectors.
- `host.cdp.attach({url: "example.com", type: "page"})` matches a URL substring and requires one match. `type` filters by an exact target type.
- `host.cdp.attach({index: 0, type: "page"})` selects a zero-based index after applying any `type` and `url` filters. The indices from `list()` describe the unfiltered order, so use `pageId` to reattach to a listed target when filtering.

## Humanized browser input

Browser and CDP input use humanized movement and typing by default. Set `host.humanize = false` to restore direct input for the current flow (including retained browser/CDP handles); set it back to true to re-enable without restarting the browser. The setting persists across applies in the same flow and does not affect other flows. Playwright mouse moves, clicks (including locator clicks), wheel and ordinary keyboard typing are covered; explicit multi-step moves, explicit typing delays, fill/insertText, and explicit key events retain their original behavior. CDP ordinary `Input.dispatchMouseEvent` calls are covered; pass `{ humanize: false }` as the third argument to `send` for an exact single protocol dispatch. Other CDP commands are unchanged.{{#host_gui}} GUI/desktop input is unchanged.{{/host_gui}}

{{#host_gui}}## Discover and identify windows

~~~js
const windows = await host.gui.windows();
return windows.filter(w => w.title);
~~~

~~~js
return await host.gui.process(/notepad\.exe/i).windows();
~~~

Window selectors support hWnd, processId, process, title, text, className, controlId and visible. String title/class selectors match exactly; regular expressions are supported. Process strings match the executable basename (including .exe) or full path, case-insensitively; numeric process selectors match PID. Process selector objects support pid, exe, name and path. Window objects are lazy identity descriptions re-resolved on each operation. Use matches() for enumeration, current() for one resolved target, and fromHwnd(hWnd) for an exact known handle. Zero matches fail GUI_TARGET_ABSENT, multiple matches fail GUI_AMBIGUOUS_TARGET for single-target operations. Refine selectors rather than guessing.

## Inspect and operate semantic controls

~~~js
const w = host.gui.window({ title: "Open File", className: "#32770" });
return await w.uia.inspect({ maxDepth: 4, maxNodes: 100 });
~~~

~~~js
const w = host.gui.window({ title: "Open File", className: "#32770" });
return await w.ui({ role: "Edit", automationId: "1148" }).matches();
~~~

UI selectors can use role, name, automationId, className. Use matches() to enumerate, info() for one element, inspect(options) for its subtree. Element actions are invoke(), setValue(text), toggle(), select() and focus(). For example, after confirming the exact selector, await w.ui({name:"Open", automationId:"1"}).invoke(). Re-inspect or capture to confirm the outcome. Native HWND descendants can be inspected with w.nativeTree({maxDepth: 4}) and selected with w.window(selector).

## Capture and interact

~~~js
const w = host.gui.window({ title: "Open File", className: "#32770" });
return await host.observe.image(await w.capture({ via: "wgc" }));
~~~

Capture requires via: "printWindow" or "wgc"; check available before observing if capture fails. The high-level alternative is await host.desktop.window(selector).screenshot().

Coordinates default to client space; use space: "screen" for absolute screen coordinates. Explicit mechanisms:

- w.post.click(point, {button}), w.post.wheel(point, notches), w.post.key(key), w.post.text(text): posted messages, no implicit physical fallback.
- w.physical.click(point), w.physical.drag(from, to), w.physical.wheel(point, notches, {horizontal: false}): actual cursor/input. Positive wheel notches scroll up/right; negative down/left.
- w.physical.key("Control+A"), w.physical.type("text"): real keyboard input into the focused control. Explicitly activate the target first with await w.activate() and check acquired; keyboard actions reject a non-foreground target.
- w.raw.postMessage(message, wParam, lParam): explicit native message delivery.

Physical mouse input acts at the actual screen position; ensure the target is visible and unobstructed. Delivery/attempt is not verification of semantic success; observe after acting.

## High-level desktop actions

~~~js
const w = host.desktop.window({ title: "Open File", className: "#32770" });
return await host.observe.image(await w.screenshot());
~~~

`desktop.process(...).window(...)`, `desktop.windows(selector)`, `window.matches()` and `window.current()` work like GUI discovery. The window supports `click(point)`, `rightClick(point)`, `doubleClick(point)`, `scroll(point, direction, amount)`, `key(combo)`, `type(text)` and `screenshot()`. The default cursorless preference may use semantic, posted-message, visual and physical fallbacks. Use `host.gui` when the exact mechanism matters. Desktop windows also expose `ui(selector)` and `uia.inspect(options)`, or `toGui()` for the full explicit surface.

Pass an action object to `dispatch`. For example, `await w.dispatch({action: "type", text: "notes"}, {cursorless: true})` returns the raw action result. Check `result.ok` before using the result.

## Diagnostics

`await host.gui.status()` checks the GUI worker. {{/host_gui}}
