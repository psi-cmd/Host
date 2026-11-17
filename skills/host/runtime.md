# Host runtime

Every apply result carries the flow `id`, including failures. A flow identifies a namespace/trajectory, not a console.

## Optional task-scoped documentation routing

`README_FIRST({task:"..."})` can ask a Decision model to select up to four additional Host topic or elevated-capability manuals for the current task, in addition to the always-present base manual. It is opt-in: without `task`, no model call is made. The default provider is Google (`gemini-decision-1` at `https://generativelanguage.googleapis.com/v1beta/decisions`). Supply `HOST_DOC_ROUTER_GOOGLE_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or the generic fallback `HOST_DOC_ROUTER_API_KEY` to the Host process. To use the optional OpenAI backend, set `HOST_DOC_ROUTER_PROVIDER=openai` and supply `HOST_DOC_ROUTER_OPENAI_API_KEY` or `OPENAI_API_KEY`, which take precedence over the generic fallback (its original model and endpoint remain the defaults for that provider). `HOST_DOC_ROUTER_MODEL` and `HOST_DOC_ROUTER_ENDPOINT` can override either provider's defaults. A routing failure leaves the base manual intact. Selection does not change the README receipt hash.

Within an existing flow, `await host.routeDocs(task, { provider, threshold, maxDocs })` returns `{ status, provider, selected, text, usage?, request? }`; `text` contains the selected full Host topic or elevated-capability documents, `usage` is the upstream token accounting when available, and `request` reports character counts and question count. An absent key returns `status:"unavailable"`, without speculative selection. Use `host.doc(topic)` or `host.elevated.doc(name)` when you already know the needed document or when routing is unavailable. The Decision model only chooses among the Host topic and installed capability catalogs; it does not search arbitrary project documents or guarantee that every necessary document will be selected.

Only the task and document name/summary catalog are sent to the decision provider. Selected full manuals are read locally after selection, not uploaded. Google Decision 1 does not support remote context caching, so repeated task evaluations submit the summary catalog each time. The shared input is sent once per batch of document questions; no generation/output tokens are billed by Gemini Decision 1.

The sandbox is `{ host, console }`; there is no direct `fs` or `fetch`. `setTimeout`/`clearTimeout` are apply-scoped: awaited timers work normally, while pending timers are cancelled when the apply ends. Put retained live handles directly on a top-level user key such as `host.ns.dev`; nesting a handle inside another object does not retain it. Reserved keys must not be overwritten:

- `host.ns.console` — this flow's default persistent console.
- `host.ns.workspace` — alias of `host.workspace`.
- `host.ns.mcp` — configured process-wide MCP clients.

Console lifecycle and run records: `host.profiles.doc()`.

## Failures

A failed apply returns a stable `code` (and `details` when present) beside `error`; branch on the code, not message text.

A failed `host_apply` returns a bounded plaintext `traceback` showing which Host operations actually completed, failed, or remained in flight. Use that trace for failure attribution: the history row's `apis` field is only a static source index and does not identify the failing API. Long string arguments are represented as `<string N chars>` instead of replayed. Bang constructs use stable referents such as `bang[2]@L37`, including syntax failures before execution.

## Large strings

Every string produced inside an apply has synchronous `seek(patterns, { maxChars? })`. Use it instead of returning a whole large file, log, command output, HTML, or JSON value. `patterns` is a non-empty string/RegExp or mixed array; `maxChars` defaults to 12,000 and may be 256–100,000. The result is bounded plain text with merged line context, original UTF-16 offsets and line numbers, plus partial-miss markers. It preserves the first complete match for each matching query when the budget permits. Narrow queries or raise the budget if those first matches cannot fit; when location is already known, use ordinary `indexOf` / `exec` / `slice` instead of inventing unsupported window options.
