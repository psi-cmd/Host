# Host console

The Host console is an independent stdio MCP implemented in `host/`, commonly mounted as the `host` scope through `gateway_mcp.json`. It does not share console state with the gateway's builtin WSL tools.

## Documentation ownership

[Startup instructions](../skills/host-console.md) contain flow setup, the complete basics (running commands, consoles, files, results), behavior-critical rules, the topic index generated from `host/docs.mjs`, and the generated capability catalog. `README_FIRST()` exposes these rules and indexes directly; `host.doc()` also lists the core topics. `host.doc(topic)` synchronously reads one topic; unknown names fail with `HOST_DOC_TOPIC_UNKNOWN` and the available names. There is no filesystem-path input.

- [Runtime](../skills/host/runtime.md): reserved namespace keys, failure details, seek options.
- [Profiles](../skills/host-profiles.md): `host.doc("profiles")` returns this document: admin/UAC consoles, adapters and SSH, remote Hosts, HostLink, and profile helpers.
- [Bang grammar](../skills/host/bang.md), [files](../skills/host/files.md), [messaging/Self](../skills/host/messaging.md), and [tasks](../skills/host/tasks.md).
- [Observations](../skills/host/observe.md), [browser/desktop](../skills/host/automation.md), and [Frida](../skills/host/frida.md).
- [Nested MCP](../skills/host/mcp.md), [capability authoring](../skills/host/elevated.md), and [operator REPL](../skills/host/attach.md).
- Domain contracts stay under `host-elevated/<name>/doc.md`, exposed through `host.elevated.doc(name)`; `host.elevated.list()` provides discovery.

Keep rules in README when omitting them could change tool selection, success/failure interpretation, retry behavior, ownership, or lifecycle before an agent decides to open a topic. Examples include nonzero command status with no transport error, commands surviving an apply deadline, task timeout not releasing a claim, and Frida endpoint selection avoiding duplicate injection. Summarize these decision rules directly; a document link alone is insufficient. Do not optimize startup length by hiding them.

Keep full parameter tables, grammar, implementation mechanisms, and extended examples in the owning topic. README directs agents to read that topic before first subsystem use when it is not already in context, without repeated reads on every apply. Keep core topic names/purposes and the generated capability catalog visible so agents can choose without an extra discovery call. Do not copy contracts into this operator overview. Capability `usageLine` remains a discovery hint; domain-specific recovery and authoring details belong in the capability's full document.

State each rule once. A topic document adds detail to what the README manual says and does not restate it; the topic index lives only in `host/docs.mjs` and is rendered into the manual through `{{host_doc_index}}`.

## Flow bootstrap and realms

Normally start with `README_FIRST()`, then reuse its flow id. Explicit repeat calls compare the receipt with the effective startup manual hash: unchanged calls return pinned invariants, changed manuals return startup text once again. Id-less `host_apply` remains a low-level/test path without a receipt.

The default startup manual expands `{{elevated_catalog}}` into the current capability names and usage hints. This catalog is part of the effective manual/hash: a catalog change causes the next explicit README call to return the full updated startup text. Realm manuals may use the same token or filtered variants. Reading a topic neither changes nor invalidates the startup receipt.

A [realm mount](gateway.md#host-realms) supplies its own README and pins its workspace at every apply; its `host.workspace` exposes only `get()`. Core topic documents describe the general Host API, subject to those realm constraints.

## Protocol history

Host protocol history defaults to project-local `.cache/host-apply/history.jsonl`. It records both `README_FIRST` receipts (full/pinned plus effective manual hash) and `host_apply` rows with `readmeReceipt: current|stale|missing`, allowing behavior to be compared against the exact manual cohort. Failed apply rows also carry the same bounded plaintext `traceback` returned to the caller: it records actual Host operation progress (`ok`, `ERROR`, or `in_flight`) and stable bang referents while replacing long string arguments with `<string N chars>`. The `apis` array remains a static source index and must not be used to attribute the apply failure to one of those APIs. Set `HOST_APPLY_LOG_ENABLED=false` to disable or `HOST_APPLY_LOG_FILE` to relocate it. When the live file would exceed `HOST_APPLY_LOG_MAX_BYTES` (default 64 MiB; `0` disables rotation) it is renamed to a timestamped `history-<UTC>.jsonl` archive beside it and a new live file starts; archives are never deleted automatically, so a full audit reads the archives in name order followed by the live file.
