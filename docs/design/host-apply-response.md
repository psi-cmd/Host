# host_apply response contract

Internal proposal for review. The examples describe the proposed wire format.
The [execution lifecycle](execution-lifecycle.md) defines when work ends and
how collection works. This proposal defines what the caller sees.

## Read a reply

1. Use top-level `id` to continue the flow. Use `execution.id` to inspect this
   particular edit. Never derive either identifier from the status bar.
2. If MCP reports `isError: true`, inspect `code` and `error`. Check for
   earlier side effects before retrying.
3. For a successful MCP call, read `execution.state`. Only `succeeded` carries
   `value`. A nonterminal state is a receipt. Keep the ID and let the edit run.
4. Treat the contents of `value` as script data. A script can return an error
   object, a command with nonzero exit status or another execution's outcome.

Keep the existing flat JSON object in the first MCP text block. Preserve the
two tools, input schema, transport and sibling media blocks. No second copy
of the payload, new tool, or Gateway-specific response format.

## Response variants

| Variant | MCP isError | execution.state | value | code and error |
| --- | --- | --- | --- | --- |
| Rejected before admission | true | no execution | absent | required |
| Foreground wait ended | false or omitted | running, cancelling, finalizing | absent | absent |
| Returned | false or omitted | succeeded | required, including null | absent |
| Threw | true | failed | absent | required |
| Cancelled while the original caller was waiting | true | cancelled | absent | HOST_EXECUTION_CANCELLED and message |

These variants cover Host tool replies. Transport failures and SDK validation
errors outside the handler need not contain a Host object. Empty or oversized
edits can fail before admission. A syntax error after admission has an
execution ID. A request disconnect produces no additional execution failure.

### Examples

A script returning nothing and one returning `null` have the same successful
JSON result. The caller can distinguish both from a running edit.

```json
{"id":"F","execution":{"id":"E1","state":"succeeded","elapsedMs":3},"value":null}
```

```json
{"id":"F","execution":{"id":"E2","state":"running","elapsedMs":25001,"trace":"L2:18 host.inbox.wait running 25s"},"background":"E2 running 25s"}
```

A later edit can fail while E2 continues. Output already logged by this edit
is useful for recovery.

```json
{
  "id":"F",
  "execution":{"id":"E3","state":"failed","elapsedMs":4},
  "code":"HOST_NS_BUSY",
  "error":"host.ns.mail is in use by E2.",
  "details":{"key":"mail","blockers":["E2"]},
  "logs":["Loaded local settings"],
  "background":"E2 running 29s"
}
```

## Field ownership

| Field | Shape and presence | Owner |
| --- | --- | --- |
| `id` | Valid flow ID string, or null on rejection without a valid flow | Flow |
| `execution` | Required once admitted, absent otherwise | Current execution |
| `value` | JSON projection of the return value, undefined maps to null | Script |
| `logs` | Nonempty array of captured console strings in order | Script |
| `unboundResults` | Nonempty array of completed unbound bang summaries in source order | Script |
| `observe` | Nonempty array of observation descriptors in emission order | Script |
| `code`, `error` | Stable string code and human-readable message together | Failure |
| `details` | Optional JSON-safe object, at most 4,000 serialized characters | Failure |
| `traceback`, `hint` | Optional bounded failure trace and actionable guidance, both strings | Failure |
| `background` | Compact nonempty string of active and unclaimed work | Flow at reply time |
| `mail` | Nonempty array of newly claimed `{from,text}` messages | Flow at reply time |
| `inboxError` | Nonempty string from an earlier inbox hook failure | Flow at reply time |

Omit unused optional fields. Never drop falsy script values, including
`false`, `0`, `""`, `[]` and `{}`. Order fields as identity, outcome, script
output, flow information for readability. Consumers must accept any order
and ignore unfamiliar optional fields.

**Script output.** Withhold output on a running receipt. On success return
the projected value, logs, bang summaries and observation descriptors.
On failure preserve logs and completed bang summaries alongside diagnostics.
Do not newly publish media on a failed or cancelled script. Cancellation
waives outstanding output. Preserve existing clipping and binary handling.
Failure during projection must still leave a minimal serializable error.

**Flow information.** Compute the status bar from the live flow after applying
collections. Include it on errors, even rejected edits with a recognized flow.
Only admitted foreground replies claim mail and hook errors. A rejected
request cannot drain another flow by supplying an invalid ID. Never consume
mail on detached settlement or restore prior mail when replaying a result.
Keep hook failures separate from script failure and console output.

## Execution summary

Every summary has `id` (execution ID), `state` and `elapsedMs` (nonnegative
integer, frozen at settlement). Use the same vocabulary in receipts and
`host.execution` queries.

| Optional field | Meaning |
| --- | --- |
| `trace` | Compact text for active observed calls only, absent if none |
| `omitted` | Positive count of active calls beyond the visible trace |
| `occupied` | Nonempty array of namespace keys held by this execution |
| `unclaimed` | True only on inspection of an outstanding terminal result |
| `resultUnavailable` | True when a terminal payload cannot be stored or recovered |

Provider-specific progress belongs on the relevant trace line. Replace
`execution.waiting` and `execution.transfers` only once their useful information
can be attributed to a call. Never attach process-wide transfer paths or
another execution's UAC state to a receipt. Keep the profile transfer listing
available for explicit inspection.

The separate `host.execution.trace(id, opts)` query returns
`{trace,cursor,more,gap}`. Its text may be empty. Internal spans stay
structured. A failure's `traceback` remains a diagnostic of that failure.

## Collection is a separate edit

For `return await host.execution.wait("E2")`, E4 can successfully retrieve
E2's failure. Do not promote the inner error or overwrite E4's identity.

```json
{
  "id":"F",
  "execution":{"id":"E4","state":"succeeded","elapsedMs":2},
  "value":{"id":"E2","state":"failed","elapsedMs":30001,
           "code":"HOST_ERROR","error":"late failure","logs":["started"]}
}
```

- `get` returns a summary. `result` and `wait` return that summary plus the
  stored outcome when available. Pending and cancelled targets have no
  outcome. Unknown IDs fail the inspecting call.
- Preserve the original execution state on storage failure. Return
  `resultUnavailable: true` with `HOST_RESULT_UNAVAILABLE` and a message
  in the retrieved object. This describes retrieval, never authorizes replay,
  and supersedes the normal outcome rules for that object only.
- Preserve the same failure details, hint, logs and bang output as immediate
  delivery. Do not store the original flow envelope. Repeated reads do not
  repeat side effects. Collect only on successful retrieval by a successful
  edit. Failed retrieval leaves the reminder intact.
- Keep retrieved observation descriptors with the retrieved outcome. Emit
  corresponding inline media as sibling blocks once per target per collecting
  edit, preserving order within a target. The caller's own inline media
  precede collected media. References by observation ID need no inline copy.

## Implementation boundary and rollout

Build one JSON-safe terminal outcome before choosing delivery. Use it for
immediate replies, stored results and diagnostic history projections. Compose
the foreground envelope once, then encode it as MCP content. Keep binary data
outside JSON. Preserve [existing error codes](error-model.md) and the remote
Host client's ability to read flat errors. Keep history-only fields such as
source, static API index and structured spans out of the reply.

Current behavior differs in several places. Receipts synthesize `value:null`,
failures lose logs, deferred errors can lose hints, hook errors can disappear
during MCP encoding, and some early failures consume mail without showing
the bar. Treat these as explicit compatibility changes. Update local and
remote consumers to branch on execution state first and tolerate legacy
receipts. Update the agent manual and user guide when shipping.

Acceptance tests should compare parsed MCP replies through stdio and Gateway,
including immediate and deferred success and failure, admission rejection,
null and falsy returns, partial output, mixed media, cancellation races,
repeat collection, hook errors, storage failure and concurrent flows.
Assert exact omissions as well as presence. Check that replay never duplicates
mail and a failure in one flow never discloses another flow's activity.

The [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
defines tool errors and content blocks. Google's
[long-running operation model](https://github.com/googleapis/googleapis/blob/master/google/longrunning/operations.proto)
provides a useful precedent for separating pending work from terminal outcomes.
