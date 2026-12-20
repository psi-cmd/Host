# Host console

A client calls two MCP tools. `README_FIRST` gives the agent a flow ID and
the manual for the running installation. `host_apply` runs JavaScript in that
flow. A client can reach the same interface through the [gateway](gateway.md)
or launch `node host/mcp.mjs` directly.

## What a flow remembers

An agent can save the [shells it discovered](../README.md#try-your-first-flow)
with `host.ns.profiles = host.profiles.list()`. A later edit in the same flow
can read that snapshot from `host.ns.profiles`. A variable declared with
`const` inside the first edit would be gone.

| Where a value lives | After the edit finishes | After the Host process restarts |
| --- | --- | --- |
| Local JavaScript variable | Gone | Gone |
| `host.ns` property, such as a retained browser handle | Available to later edits in that flow | Gone |
| Workspace selected with `host.workspace.set(...)` | Relative paths keep using it in that flow | Set it again |
| File written to disk | Remains on disk | Available if the same storage is present |

Two agents can work through the same process with separate flow IDs. They can
still change the same files and applications. Treat the ability to call Host
as [access to the service account](security.md).

## Flow bootstrap

How does an agent know which APIs are available? Host renders the
[startup manual](../skills/host/README.md) with the available profiles,
topic index and capability catalog. An agent can ask for a topic with
`host.doc("files")` or a capability's documentation with `host.elevated.doc("mail")`.

Host records a receipt containing the hash of the manual sent to a flow.
Repeating `README_FIRST` with the same ID returns the essential rules under
“Pinned invariants” when the hash matches. A change to the rendered manual,
including its catalog, causes the next call to return the full text.
Reading a topic leaves the receipt unchanged. A direct `host_apply` without
an ID can start a flow with no receipt.

## Protocol history

To investigate a failed edit, find its flow ID in
`.cache/host-apply/history.jsonl` under the [operator root](operations.md#runtime-state).
The log can contain source code and result previews. Treat it as sensitive.

1. Find the failed `host_apply` record. Its `traceback` follows the operations
   Host observed. A file write marked `ok` before a later `ERROR` may already
   have changed the file. An `in_flight` operation had no observed outcome yet.
2. Use `apis` to find edits that mention an API. It is a static index of the
   source. The traceback shows which calls actually ran and abbreviates long
   string arguments as `<string N chars>`.
3. Check `readmeReceipt` to see whether the flow received the current manual
   (`current`), a different version (`stale`), or none (`missing`). Match its
   hash against the `README_FIRST` entries to compare versions.

Set `HOST_APPLY_LOG_ENABLED=false` to disable logging or `HOST_APPLY_LOG_FILE`
to relocate it. The file rotates at `HOST_APPLY_LOG_MAX_BYTES` (64 MiB by
default, `0` disables rotation). Host retains archives. For a complete history,
read `history-<UTC>.jsonl` files in name order, then the live file.
