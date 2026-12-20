# Claude elevated receiver

Load the receiver with `const claude = await host.elevated.load("claude")`. Each Claude Code session needs a local `host-mail-channel` in addition to its ordinary Host MCP connection. See `docs/agent-setup/capabilities.md#claude` for setup.

On the one-time pairing event, call `const self = claude.self({channelId})` in the intended Host flow. Repeating `claude.self()` keeps the current binding. After resuming or restarting Claude, pair the new channel ID with the same flow. Pairing also transfers an existing Host Self from another provider to Claude. The flow ID, peer mail addresses and allowed senders stay the same.

`self.activeReceive.add(flowId)` allows a peer to wake this session. Use `remove(flowId)` to revoke access and `list()` to inspect senders. These methods are also available on `host.self.activeReceive`. A Host restart restores the binding if the Claude session still has its channel.

When allowed mail arrives outside an active Host apply, expect `@host Mail Received.` in Claude. Read the next ordinary Host result’s `mail[]` for the messages. A single wake can cover several messages. Receiving the wake does not acknowledge them.
