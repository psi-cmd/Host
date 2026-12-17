# Figma
Execute the native Figma API through a discovered or explicitly selected web editor, or through the local Windows development plugin and WebSocket service. Independent of Figma Console MCP and HostLink.

## Browser / CDP (no desktop installation)

By default open() attaches to the sole already-open Figma Design tab in Host's CDP-accessible Chrome. It never chooses a recent file or automatically opens a design document without an explicit URL. If no design is open, it opens the Figma homepage only when no Figma tab exists; otherwise it leaves the existing tabs alone. Log in if needed and choose a design, then retry. With multiple design tabs, pass the desired design URL or an explicit CDP handle. Use open({url: "https://www.figma.com/design/<fileKey>/..."}) to open a particular document directly. It does not require a desktop installation or REST token. A running CDP-accessible Chrome is required.

~~~js
const f = await host.elevated.load("figma");
await f.open();
~~~

For explicit dependency injection, retain the caller-owned handle on host.ns:

~~~js
const f = await host.elevated.load("figma");
host.ns.page = await host.cdp.attach({pageId: "<target id from host.cdp.list()>"});
await f.open({cdp:host.ns.page});
~~~

Both browser entry points wait for the loaded editor's window.figma API and register the same host-figma-js profile. If the native API is unavailable, open fails with a diagnostic; loading the URL alone does not guarantee the API is exposed. The module retains its discovered CDP handle in host.ns.figmaCdp; an injected handle remains caller-owned. The target file key is pinned at open; navigation to another file requires reopening. State survives applies in the same loaded page; a reload resets state. This is an observed private editor entry point, not an official compatibility guarantee.

Comments may be read independently of open(), using the caller-supplied CDP handle:

~~~js
const f = await host.elevated.load("figma");
return await f.comments.list(host.ns.page,{nodeId:"67:503",resolved:false});
~~~

Returns {fileKey,pageId,scope:"loaded-current-page",threads:[...]}. Threads include text, author, creation time, resolved flag, nodeId, stablePath, node offset, canvas position and replies. Only the loaded current-page model is read: other pages, resolved/filtered-out threads and pagination may not be represented. An unavailable model throws; an available empty model returns an empty list. The implementation uses semantic React properties, not minified module names.

## Desktop plugin (optional)

Open a desired design document (log in first if necessary), then call open({backend:"desktop"}). The capability releases its own plugin and attempts first-time import through Quick Actions and the native file picker if the Development plugin is not found. If the client is on its home page, open a document before retrying. The released files remain at a stable cache path; install() refreshes them without restarting a running plugin. Restart the plugin to use changed source. No REST token is needed.

~~~js
const figma = await host.elevated.load("figma");
return await figma.install();
~~~

Normal use:

~~~js
const figma = await host.elevated.load("figma");
await figma.open({backend:"desktop"});
~~~

open({backend:"desktop"}) starts the local bridge, reuses an existing connected document or launches Figma and activates Host Figma via Quick Actions and UI Automation. If first-time import or activation fails, import the manifest returned by install() through Plugins > Development > Import plugin from manifest and run Host Figma; then retry open(). If multiple documents are connected, use status().connections and open({session: connection.session}) to pin the target. Each Host flow registers its own host-figma-js profile; the underlying bridge and plugin state are shared across flows. Closing or restarting a plugin resets its runtime. A disconnected pinned session fails rather than silently selecting another document.

~~~text
! host-figma-js run r
await screenshot(selection()[0], {context:true, padding:32, scale:1})
! <EOF>
return await host.observe.image(r.value);
~~~

Source can be a JavaScript expression (including await) or a statement body with explicit return. Use the persistent state object for values/functions needed by subsequent calls; local const/let declarations are scoped to a single execution. The native figma API is always in scope. Execution stays in the chosen native Figma realm (web renderer or desktop plugin).

Helpers:
- node(id): async node lookup, accepts colon or URL-form IDs.
- selection(): native selected nodes.
- documentState(): current file/page/selection summary.
- state: persistent mutable namespace shared by callers of the same loaded page or plugin.
- screenshot(nodeOrId, {scale:1, format:"PNG", context:false, padding:0}): isolated export; context or padding uses a temporary page-level slice, removed in finally. screenshot({x,y,width,height}, opts) captures a region on the current page. Defaults to the first selected node. Supports PNG/JPG.

Returned ArrayBuffer and typed arrays containing PNG/JPEG/WebP are automatically serialized to observe-compatible image values; other bytes are encoded as binary values. Nodes return id/type/name; use native API to select further fields. Nested images work, and stdout omits encoded payloads. Results are limited to 8 MiB encoded JSON; reduce screenshot scale/region if needed. A timed-out execution may still run; do not retry edits blindly.

Desktop status() returns the released manifest path and currently connected sessions (page metadata from connection time; documentState() is live). Figma may not expose fileKey to development plugins; session is the reliable connection identifier. The bridge listens on localhost:9243. No other project, extra npm dependency or Host core changes are required.
