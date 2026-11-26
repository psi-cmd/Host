# Claude elevated receiver

`const claude = await host.elevated.load("claude")` is the provider adapter that binds the current Host flow to the current Claude Code session. It is deliberately smaller than ChatGPT Self: no generic session base class is introduced, and no ChatGPT-only operations are emulated.

Pairing is supplied by the local `host-mail-channel` MCP Channel. Each Claude Code session starts its own channel process; that process generates a `channelId`, registers a loopback wake endpoint under `.cache/claude-channel/`, and sends the session a one-time pairing Channel event. On that event, call `claude.self({channelId})`. Repeating `self()` is idempotent for the current binding; calling `self({channelId:newId})` re-arms the same Host flow after a resumed/restarted Claude session while preserving its activeReceive sender list. Explicit `self({channelId})` also transfers an existing ChatGPT Host Self to Claude, with the same flow ID and both mail directions unchanged. Host owns the authoritative Self provider and incoming sender allowlist (`.cache/self-bindings.json`) and automatically re-arms the currently selected provider after restart; inactive providers must not wake the flow.

`self.activeReceive.add(flowId)` grants one peer Host flow wake authority. `remove(flowId)` revokes it and `list()` returns the current allowlist. The same object is bound to `host.self.activeReceive`, so existing routines such as ChatGPT `routines.subtask()` can subscribe a Claude parent without knowing its provider.

When matching Host mail becomes observable while this flow has no active Host apply, the listener POSTs only a wake to the paired local channel. The Channel injects exactly `@host Mail Received.` into this Claude session. The mail body is never copied into the Channel; it remains in Host and arrives through the next ordinary Host result's `mail[]`. Multiple queued messages may coalesce into one wake, and Channel transport acceptance is not treated as mail acknowledgement.

The local Channel is separate from the ordinary Host MCP connection. This matters when Claude reaches Host through an HTTP MCP endpoint: Claude Code Channels are local stdio MCP subprocesses. During the research preview, configure this repository's `host-elevated/claude/channel-server.mjs` as a local MCP server (for example named `host-mail-channel`) and start Claude Code with `--dangerously-load-development-channels server:host-mail-channel`.

The binding, sender list and Host listener are process-local. Restarting Host clears them; restarting/resuming Claude creates a new local channel and its pairing event re-arms the current flow.

