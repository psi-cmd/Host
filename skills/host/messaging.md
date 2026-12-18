# Host messaging and Self

`host.message(targetId, text)` queues peer mail and returns `{from,to,queued:true}`, even if the target has no current namespace in this process. Delivery is once, in queue order, through the receiving apply's `mail:[{from,text}]`. Delivery state is process-local; every successfully queued message is also appended to persistent receive history.

`host.inbox.history({offset?,limit?,from?})` defaults to `offset:-10, limit:10`; negative offsets count from the end, and `from` accepts one sender id or an array. One-result reads return stored text in full; multi-result reads preview each message at 8,000 characters and mark incomplete text with `truncated:true`, including already-incomplete old backfill.

`host.inbox.onMailAfterApplyOnce(callback|null)` arms one one-shot post-apply mail hook for this flow; `onMailAfterApply(...)` remains a compatibility alias. It fires after the current apply has ended when queued mail is available, without consuming that mail. Later `host_apply` calls without mail leave it armed. If a later apply actually claims queued mail for this flow, that consumption cancels the hook and the consuming apply result carries a warning.

`host.inbox.onMail(callback|null)` installs/cancels one process-local persistent mail listener for this flow. It survives later mail claims and receives `{pending,sequence,senders}` whenever new queued mail becomes observable while the flow has no active apply. `host.inbox.pendingCount({from?})` can count all queued mail or only mail from selected sender flow ids.

`host.self` identifies this flow's bound agent receiver: `{id,provider,activeReceive}`. `activeReceive` supplies `add(flowId)`, `remove(flowId)`, and `list()`. Until a receiver is bound, accessing `host.self.activeReceive` throws `HOST_SELF_ACTIVE_RECEIVE_UNAVAILABLE`. Providers are capabilities: `host.elevated.list().filter(c => c.selfProvider)` shows the ones installed, and each provider's own document says how it binds and wakes its agent. The provider, wake target and incoming sender allowlist survive Host restart. See `host.doc("elevated")` for the provider contract. A deliberate provider change requires the new adapter's explicit `self({ ...target })` call; it transfers ownership without changing `host.id`, peer mail addresses, or sender allowlist.

Provider-specific wake, goal, recovery, child-agent, and handoff behavior is described in the selected provider's `host.elevated.doc(name)`.
