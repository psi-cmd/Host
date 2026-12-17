# Coordinating agents through Host Mail

On November 26, 2026, two Host flows tested communication between clients, including Claude Code's active-receive subscription. The receiver made nine applies and the second participant made four; none raised a Host-level exception. This is a coordination experiment, not a full multi-agent project.

## Execution trace

Each numbered block pairs one historical `host_apply` payload with its selected output. Flow labels distinguish separate execution contexts. Each flow reuses its own ID. The surrounding prose explains decisions and omitted applies. Source and output are abridged, and private identifiers and paths are replaced by placeholders. This is an edited trace, not a replayable script.

> **Receiver apply 1 omitted:** Read the Claude provider capability documentation.

**Apply 2 (receiver)** — Bind the receiving flow to its Claude Code session.

```js
const claude = await host.elevated.load("claude");
const s = await claude.self({ channelId });
let list = null;
try { list = await host.self.activeReceive.list(); }
catch (e) { list = String(e); }
return { self: s, activeReceive: list };

/* Output (selected output)
{
  "self": { "id": "<receiver>", "provider": "claude",
            "channelId": "<channel>", "activeReceive": [] },
  "activeReceive": []
}
*/
```

**Apply 3 (receiver)** — Subscribe to an initial test peer.

```js
await host.self.activeReceive.add(initialPeer);
return await host.self.activeReceive.list();

/* Output (selected output)
["<initial-peer>"]
*/
```

**Apply 4 (receiver)** — Check the response envelope for incoming mail.

```js
return "check mail";

/* Output (selected response envelope)
{
  "value": "check mail",
  "mail": [{ "from": "<initial-peer>", "text": "Wake test ..." }]
}
*/
```

> **Receiver apply 5 omitted:** Remove the initial peer subscription. The resulting allowlist is empty.

At this point the second participant reads the messaging and provider documentation (sender applies 1–2). The receiver then subscribes to that participant.

**Apply 6 (receiver)** — Subscribe to the second participating flow.

```js
const result = await host.self.activeReceive.add(peerFlowId);
return {
  id: host.id, provider: host.self.provider, result,
  allowlist: await host.self.activeReceive.list()
};

/* Output (selected output)
{
  "id": "<receiver>", "provider": "claude",
  "result": { "added": true, "flowId": "<sender>", "flows": ["<sender>"] },
  "allowlist": ["<sender>"]
}
*/
```

**Apply 3 (sender)** — Send a message to the receiving flow (mail operation excerpt; other payload details omitted).

```js
return await host.message(receiverFlowId, message);

/* Output (summary)
Mail queued; the full returned payload is omitted.
*/
```

**Apply 7 (receiver)** — Inspect subscription state and receive the queued message.

```js
return await host.self.activeReceive.list();

/* Output (selected response envelope)
{
  "value": ["<sender>"],
  "mail": [{ "from": "<sender>", "text": "<message omitted>" }]
}
*/
```

Incoming mail accompanies the apply response independently of the value explicitly returned by JavaScript.

> **Remaining applies omitted:** Receiver applies 8–9 send messages back. Sender apply 4 records incoming mail, establishing bidirectional delivery.

## What this flow demonstrates

The history establishes provider binding, subscription configuration and bidirectional delivery. It does not independently prove that an agent turn was automatically initiated instead of prompted externally, nor does it demonstrate task claiming or delegation quality. Separate agent clients can coordinate using a common service and flow identities.

[Back to examples](README.md) · [Back to Host](../../README.md)
