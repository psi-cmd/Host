# Host runtime

Every apply result carries the flow `id`, including failures. A flow identifies a namespace/trajectory, not a console.

The sandbox is `{ host, console }`; there is no direct `fs` or `fetch`. `setTimeout`/`clearTimeout` are apply-scoped: awaited timers work normally, while pending timers are cancelled when the apply ends. Put retained live handles directly on a top-level user key such as `host.ns.dev`; nesting a handle inside another object does not retain it. Reserved keys must not be overwritten:

- `host.ns.console` — this flow's default persistent console.
- `host.ns.workspace` — alias of `host.workspace`.
- `host.ns.mcp` — configured process-wide MCP clients.

Console lifecycle and run records: `host.doc("profiles")`.

## Failures

A failed apply returns a stable `code` (and `details` when present) beside `error`; branch on the code, not message text.

A failed `host_apply` returns a bounded plaintext `traceback` showing which Host operations actually completed, failed, or remained in flight. Use that trace for failure attribution: the history row's `apis` field is only a static source index and does not identify the failing API. Long string arguments are represented as `<string N chars>` instead of replayed. Bang constructs use stable referents such as `bang[2]@L37`, including syntax failures before execution.

## Large strings

Every string produced inside an apply has synchronous `seek(patterns, { maxChars? })`. Use it instead of returning a whole large file, log, command output, HTML, or JSON value. `patterns` is a non-empty string/RegExp or mixed array; `maxChars` defaults to 12,000 and may be 256–100,000. The result is bounded plain text with merged line context, original UTF-16 offsets and line numbers, plus partial-miss markers. It preserves the first complete match for each matching query when the budget permits. Narrow queries or raise the budget if those first matches cannot fit; when location is already known, use ordinary `indexOf` / `exec` / `slice` instead of inventing unsupported window options.
