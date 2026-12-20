# Host execution lifecycle

Internal design decision. See the [Host console](../host-console.md#when-an-edit-takes-longer-than-expected)
and [runtime reference](../../skills/host/runtime.md#executions) for the shipped behavior.

## Decision

One accepted `host_apply` starts one execution in its flow. Host runs the
submitted script once, including statements after a long await. The caller
waits up to `timeout` (default 25 s, maximum 30 s). On expiry Host returns a
handle to that same execution. No work moves, restarts, or needs a resume call.
This applies equally to built-ins, bang cells and elevated methods.

The wait includes setup and finalization. A fast script returns its usual
result or error. A slow script can still fail after the first response. A
transport disconnect or request cancellation ends that wait only. Provider
timeouts, explicit operation budgets and execution cancellation retain their
own meanings. There is no implicit 30 s execution limit.

The execution lives in the Host process. A restart loses live executions and
their in-memory results. Host must never replay arbitrary JavaScript on restart.
Mail snapshots and other domain recovery records remain useful.

## Example

An agent submits this edit in flow F.

```js
const mail = host.ns.mail;
const r = await mail.archive({ query: { from: "news@" } });
host.ns.lastArchive = r.op;
return r;
```

At 25 s the normal MCP success channel carries a Host envelope like this.

```json
{
  "id": "F",
  "background": "E17 running 25s",
  "execution": {
    "id": "E17", "state": "running", "elapsedMs": 25000,
    "trace": "L2:22 mail.archive running 25s",
    "occupied": ["mail"]
  }
}
```

Line 3 has not acquired a key yet. A subsequent apply can inspect E17 or use
an unrelated console. E17 can still encounter a conflict on line 3 after the
archive succeeded. Its trace must show both outcomes. Retrying the edit would
start another archive. The safe next action is to inspect E17.

## Ownership and transitions

| Owner | Owns | Releases |
| --- | --- | --- |
| Flow | Namespace, retained handles, profiles, inbox and execution index | Explicit flow close |
| Execution | VM, gate, timers, effects, trace, logs, observations, key claims and temporary resources | One finalizer after settlement |
| Waiter | Response deadline, connection and subscription | Response, expiry or disconnect |
| Capability | Provider limits, progress, domain operation IDs, undo and recovery | Its own operation contract |

Allocate a unique execution ID and per-flow sequence before compilation.
Index the record before invoking user code. Syntax errors have an identity
too. A flow ID, request ID and Mail operation ID each identify different things.

```text
execution   running ────────────────────────► finalizing ─► succeeded | failed | cancelled
                └──► cancellation requested ──────┘
waiter      waiting ─► terminal reply | running receipt | disconnected
```

1. Start one supervised promise. Attach success and failure observers immediately,
   including for work with no waiter. Bind the execution to the existing async
   context. Retained capabilities must resolve the *calling* execution.
2. Race only the waiter's response against its clock. Choose once. If the
   outcome is already published, prefer it. Otherwise return the current
   nonterminal state and ID. A late completion remains retrievable.
3. On normal return flush registered effects and resolve deferred values. On
   failure or acknowledged cancellation abort outstanding effects once.
   Capture a bounded result or structured error while resources are valid.
4. Disable the gate, clear script timers, unregister this execution's inbox
   wait, clean up unretained handles, then release claims and active counts
   even if cleanup fails. Record cleanup errors alongside the primary outcome.
   Publish a terminal outcome exactly once and notify waiters.

An unawaited promise does not extend script lifetime. Only awaited work and
registered effects join finalization. A pending external effect may outlive a
failed script. Mark its outcome unknown when completion cannot be established.
Do not equate execution failure with rollback.

## Inspection through the existing Host surface

Keep the two MCP tools and the Gateway transport unchanged. Reserve top-level
`execution` for Host metadata, separate from user `value`. Keep `id` as the
flow ID. Include the execution ID on fast replies and errors too. Preserve
existing error codes, logs, observations and unbound bang output.

| Call inside a later apply | Semantics |
| --- | --- |
| `host.execution.list()` | All outstanding entries via pagination, then recent history |
| `host.execution.last()` | Latest earlier work by admission order, excluding self and inspection-only edits |
| `host.execution.get(id)` | State, elapsed time, occupied keys, current operations, progress and result availability |
| `host.execution.trace(id, { after, limit })` | Bounded changes after a cursor, including completions of older calls |
| `host.execution.result(id)` | Nonblocking, repeatable terminal outcome or current summary |
| `host.execution.wait(id, { ms })` | Wait up to the lesser of the requested interval and remaining foreground budget, then return as for result |
| `host.execution.cancel(id)` | Idempotent cooperative stop request and current state |

Inspection requires the owning flow. Reject self-waits and cycles. Classify
inspection-only edits from actual calls, never by scanning source strings.
Always allow lookup by explicit ID. Reserve capacity for inspection and
cancellation even when work admission is full. Waiting for a running target
must leave time to return its summary, avoiding chains of background pollers.

Return the original outcome as data, including the target's ID and any error,
distinct from failure of the inspecting apply. Reuse the existing MCP media
projection for retrieved observations. Never re-run effects, claim old mail
or duplicate history on retrieval. Apply no fixed execution-count quota.
Bound retained memory by bytes. Keep compact indexes in memory and allow
large projected results to spill to private flow storage. Reclaim collected
payloads first. Reject new work under resource pressure before starting it,
keeping inspection and cancellation available. Report truncation explicitly.

## Background status bar

Every `host_apply` reply for an identified flow, including errors and running
receipts, shows a compact line when that flow has outstanding background work.
Use a separate top-level `background` string alongside `value`, `logs` and
`mail`. Omit the key when empty. No polling is required.

```json
{
  "id": "F",
  "value": 42,
  "background": "E17 failed 1m02s unclaimed | E21 running 9s | +27 more"
}
```

Bound the string length. Show unclaimed failures first, then active work
(including `cancelling`), then unclaimed successes. Within each group use
admission order. Reserve space for the omitted count. Every omitted ID
remains accessible through `host.execution.list()`. Measure elapsed time
from execution start, including the foreground wait. Freeze at settlement.

- Enter the index when the original waiter yields or disconnects. Include
  the newly yielded execution once, even on its first receipt. Ordinary
  foreground completions and the inspection itself do not create reminders.
- Success and failure remain indexed until collected. Listing, tracing and
  waiting without obtaining a terminal outcome leave the reminder intact.
- An explicit `result(id)` or `wait(id, ...)`
  returning a terminal outcome stages collection. Commit it when the
  retrieving edit succeeds and Host builds its final reply. A failed edit
  or a running receipt leaves the reminder intact. This is a Host-side
  acknowledgement, with no guarantee of transport delivery. Repeat reads
  remain possible during normal retention. Concurrent collections are idempotent.
- Take one snapshot after applying collections, immediately before formatting
  the reply. Keep the bar out of stored outcomes so replay cannot display
  stale status. Maintain a flow-local index updated on transitions. Never
  scan history, query providers or copy result bodies to render it.
- Unclaimed results do not expire within a live flow. Explicit flow close
  releases stored payloads. Spill storage provides no restart recovery.

## Shared state

Start with fail-fast claims on ordinary top-level `host.ns` keys, scoped to
one flow. Resolve owners from the active execution, including through a
namespace proxy retained by an earlier script.

| Access | Claim until finalization |
| --- | --- |
| Read primitive or absent key | Shared read, including a missing-key lookup before `??= await` |
| Read object or function | Exclusive key and top-level object identity |
| Assign, delete or define | Exclusive key, plus identity for a stored object or function |

Same-owner access is reentrant. Upgrade a read only when no other reader
exists. Check descriptor access as well as ordinary access. Enumeration of
names alone does not acquire every value. Keep claims through the entire
execution, including the foreground phase. Never block on another owner.
Report `HOST_NS_BUSY` with the key and blocking execution IDs. A synchronous
Proxy trap cannot suspend and retry an assignment safely.

Claims start on access. In `host.ns.x = await f()`, the assignment trap runs
after the await. No promise of a future write reservation or transaction.
Direct aliases share an identity claim. Deep aliases, captured references,
files, mailbox accounts and independently opened handles remain outside this
guarantee. Avoid recursive proxies and source prediction.

Reserved console, workspace and nested MCP accessors keep their resource
semantics. Preserve console queueing. Resolve relative paths at operation
start. Guard destructive shared lifecycle changes separately. Reject
`host.close()` while another execution in the flow is active. Closing from
the sole execution must still allow its own finalization and reply.

## Trace and history

Extend [the operation trace](../../host/apply/trace.mjs). Allocate a span ID
at call entry, with parent when known, original source line and column,
start/end offsets, status and optional bounded progress. Preserve bang source
locations through transformation. Capture ordinary call sites at the Host
boundary. Instrument exported capability methods at their public boundary
including retained handles, preserving identity, receiver and sync returns.
Do not proxy arbitrary returned data or bind a handle to its loading trace.

Keep structured spans in history. Render only active operations in the initial
receipt and live summaries, omitting `trace` when none are active. On explicit
trace queries return compact lines with `cursor`, `more` and `gap` outside the text.
Show the latest completed operations and **all** outstanding branches within
the display budget, with an omitted count. Parallel calls can finish out of
order. Use a monotonic change cursor separate from span IDs. Coalesce progress
and report cursor gaps. Keep open spans visible when trimming older events.
Omit arguments and return bodies by default. No repeated source or mailbox
content in progress events.

Capture a progress reporter at the call site. Text, absolute snapshots and
counter increments update the same span. Text overrides the display while
preserving the structured count. Repeated identical text leaves the cursor
unchanged. A callback from a shared worker
can report to multiple callers by invoking each caller's reporter. The
kernel releases the reporter's references to the event and trace on
settlement. Providers own subscription cleanup. See the
[capability authoring guide](../../skills/host/elevated.md).

This answers “which operations started or finished?” A gap means no observed
Host call. It cannot prove which pure JavaScript line is executing, whether a
branch will run, or whether a provider committed an unanswered write. A blocked
Node event loop also blocks the waiter timer. Hard preemption requires an
isolation boundary and is outside this proposal.

Keep [apply history](../../host/apply/log.mjs) indexed by flow and execution.
Write one terminal apply row with total elapsed time and a bounded trace
summary. For a yielded execution record a small linked start/continuation
event before returning the handle. A missing terminal row after restart
means outcome unknown. Keep the static `apis` index distinct from runtime
evidence. Gateway correlation is unnecessary for this lookup.

## Interactions that need explicit handling

- **Inbox.** Claim queued mail once when preparing a foreground reply, including
  a running receipt. A detached completion must not consume mail invisibly.
  Run after-apply hooks at execution completion. An inspection apply cannot
  cancel another execution's inbox waiter. Keep existing flow-level exclusivity
  where only one inbox listener is supported.
- **Cancellation.** An accepted `cancel(id)` waives delivery of the target's
  result. Show `cancelling` while Host drains work. Deny further Host effects,
  wake cancellable waits and retain claims until settlement. Discard the late
  return value, keep the terminal history and remove the reminder without
  requiring collection. If completion won the race, leave the existing
  result available and unclaimed. Repeat cancellation is idempotent.
  Host cannot preempt arbitrary JavaScript or promise that an external
  operation stopped. Record uncertain effects. Capabilities own special
  cancellation semantics such as terminating a render or stopping a mail
  batch. A disconnected waiter never waives the result.
- **Deadlines.** Only the foreground waiter and bounded execution inspection
  use the reply deadline. Await provider work directly. Provider timeouts and
  explicit operation budgets remain independent. Remote calls expose the
  remote Host's handle and flow identity.
- **Mail.** Retain target snapshots, chunking, progress, domain errors and
  undo. Remove implicit foreground slicing only after the execution contract
  works. Preserve explicit `seconds`, legacy `resume(op)` and standalone
  sweep behavior. A completed script can return a partial domain operation.

## Delivery and acceptance

1. Add execution identity, live trace and terminal history under the current
   behavior. Test successful, failing and overlapping applies, retained Mail
   methods, bang line mapping, parallel spans and bounded trace gaps.
2. Move finalization and ownership into the kernel. Test key conflicts, aliases,
   failed upgrades, retained handles, independent keys, inbox waits and close.
3. Switch MCP waiting and inspection together. Test with controlled promises
   across the deadline, disconnects, late errors, cancellation races, resource
   cleanup, eviction and result/media retrieval. Check the status bar on
   successful and failed replies, simultaneous completions, flow isolation,
   frozen durations, non-consuming inspections, failed retrieval edits,
   repeated collection, overflow counts, pagination, storage pressure,
   cancellation before and after completion and removal of the final reminder.
   Verify one external write,
   one terminal record and no duplicate inbox delivery through stdio and Gateway.
4. Migrate capability-specific timing workarounds. Verify Mail continues
   without polling, a later failure retains the operation ID, and undo still
   restores only changed messages. Publish the human guide and agent contracts
   when the behavior ships.

Tune display and storage budgets against actual usage. Measure source capture
overhead and test cancellation support at each resource boundary.
No new job service, durable script
replay or MCP extension is required.

## References

- [Codex unified exec](https://github.com/openai/codex/tree/main/codex-rs/core/src/unified_exec) separates the caller's wait from process lifetime.
- [Playwright Trace Viewer](https://playwright.dev/docs/trace-viewer) links actions to source locations and elapsed time.
- [OpenTelemetry tracing API](https://opentelemetry.io/docs/specs/otel/trace/api/) describes span identity, timing and parentage.
