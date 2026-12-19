# Host runtime

The README manual covers flows, retention on `host.ns`, apply-scoped timers, failure codes, and `seek`. This topic adds the details.

## Reserved namespace keys

- `host.ns.console` — this flow's default persistent console.
- `host.ns.workspace` — alias of `host.workspace`.
- `host.ns.mcp` — configured process-wide MCP clients.

## Failures

A failed apply returns `details` beside `code` when the error carries them. Long string arguments appear in the `traceback` as `<string N chars>` instead of being replayed. Bang constructs use stable referents such as `bang[2]@L37`, including syntax failures before execution.

## seek options

`patterns` is a non-empty string/RegExp or a mixed array; `maxChars` defaults to 12,000 and may be 256–100,000. The result is bounded plain text with merged line context, original UTF-16 offsets and line numbers, plus partial-miss markers. It keeps the first complete match for each matching query when the budget permits; narrow the queries or raise the budget if those first matches cannot fit. When the location is already known, use ordinary `indexOf` / `exec` / `slice` instead of inventing unsupported window options.

## Restarting Host

`host.restart()` makes the Host MCP server exit about half a second after the current reply, so that a fresh process loads Host's code again. Under the gateway Host comes back on its own. A client that started Host directly has to reconnect. Every flow loses its in-process state, including `host.ns`, consoles, sessions and workspace. In a normal flow, `host.workspace.get()` returns `null` until you set the workspace again. Realm flows use their pinned workspace on each apply. Use `host.restart()` after changing Host's own code. Capability code reloads through `host.elevated.load()`.
