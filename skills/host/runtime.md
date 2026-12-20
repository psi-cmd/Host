# Host runtime

The README manual covers flows, retention on `host.ns`, apply-scoped timers, failure codes, and `seek`. This topic adds the details.

## Executions

Use the top-level `id` for the flow and `execution.id` for one edit. Only `succeeded` has `value` (null for no return). A `cancelled` edit has no result. MCP `isError` means this edit was rejected or failed. A failed background task leaves a reminder even if the current edit succeeds. On the same flow:

- `host.execution.last()` shows the preceding work, skipping inspection-only edits. `list({after,limit})` pages through work in admission order (default 32, max 100). Pass the last returned ID as `after`.
- `host.execution.get(id)` shows state, elapsed milliseconds, occupied keys and active calls as compact `trace` text. `trace(id,{after,limit})` returns `{trace,cursor,more,gap}` with one line per observed call, including completed calls, locations and progress. Pass the last `cursor` as `after`. A gap indicates trimmed events. Unobserved JavaScript has no live line marker.
- `return host.execution.result(id)` returns a summary immediately or collects the outcome. `return await host.execution.wait(id,{ms:5000})` waits up to the specified time (default 1000 ms), capped by the remaining foreground wait. Check `state` before using `value`. A failed target returns `error`, `code` and any `traceback` as data. If `resultUnavailable` is true, retrieval failed. Check for side effects before retrying.
- Running work and unclaimed outcomes appear in `background`. A successful edit that retrieves a terminal result clears its reminder. Recent results may be read again. Closing the flow or restarting Host loses them.
- `host.execution.cancel(id)` requests a cooperative stop and gives up the pending result. While `cancelling`, work may still be settling. External actions may complete. Use the capability's own cancellation API where needed.

Concurrent edits can use independent `host.ns` keys. Reading an object or function reserves it exclusively, including direct aliases. Primitive reads can share a key. Writes need exclusive access. On `HOST_NS_BUSY`, inspect `details.blockers` and check for earlier side effects before retrying. Wait for other executions before `host.close()`.

## Reserved namespace keys

- `host.ns.console` — this flow's default persistent console.
- `host.ns.workspace` — alias of `host.workspace`.
- `host.ns.mcp` — configured process-wide MCP clients.

## Failures

A failed apply returns `details` beside `code` when the error carries them. Long string arguments appear in the `traceback` as `<string N chars>` instead of being replayed. Bang constructs use stable referents such as `bang[2]@L37`, including syntax failures before execution.

## seek options

`patterns` is a non-empty string/RegExp or a mixed array; `maxChars` defaults to 12,000 and may be 256–100,000. The result is bounded plain text with merged line context, original UTF-16 offsets and line numbers, plus partial-miss markers. It keeps the first complete match for each matching query when the budget permits; narrow the queries or raise the budget if those first matches cannot fit. When the location is already known, use ordinary `indexOf` / `exec` / `slice` instead of inventing unsupported window options.

## Restarting Host

`host.restart()` makes the Host MCP server exit about half a second after the current reply, so that a fresh process loads Host's code again. Under the gateway Host comes back on its own. A client that started Host directly has to reconnect. Every flow loses its in-process state, including `host.ns`, consoles, sessions and workspace. `host.workspace.get()` returns `null` until you set the workspace again. Use `host.restart()` after changing Host's own code. Capability code reloads through `host.elevated.load()`.
