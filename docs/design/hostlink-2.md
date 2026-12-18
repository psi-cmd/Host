# Design: HostLink/2 wire protocol

Status: implemented (2026-12-18), with the corrections from the implementation review folded in below.

Decisions:
- HostLink/1 is retired without compatibility. The server accepts only
  HostLink/2; every client is updated in the same change.
- JSON-RPC 2.0 is the message format. No JSON-RPC library is added: HostLink
  keeps one request table of its own (see Host side).
- Public behavior does not change. `host.profiles`, `host.run` results,
  timeouts, profile replacement and the bootstrap URLs stay as they are; only
  the bytes on the connection change.

HostLink is for this: a one-line bootstrap pasted into a shell, a page, a Python
process or Mathematica connects back to Host through the HTTPS gateway, with
nothing installed and no inbound port on the remote side. HostLink/2 keeps that
and replaces the home-made wire protocol with standard parts.

## Why

HostLink/1 grew one feature at a time:

- **Two framings.** WebSocket already delivers whole messages. HostLink/1
  turns the connection into a byte stream (`host/websocket-stream.mjs`) and
  splits it again into newline-delimited JSON (`host/link-message.mjs`).
- **Base64 for every byte.** Shell and file bytes travel as base64 inside
  JSON: a third larger, and one JSON parse per chunk.
- **A custom request/response protocol.** `execute`/`result`,
  `file.read`/`file.data`/`file.result`, `file.write.open`/`.data`/`.commit`,
  `stream.open`/`.data`/`.end`/`.exit`/`.error` and `control.replaced` each
  invent their own correlation, status and error fields (`status: 44` means
  "file not found").
- **A custom handshake line**, `HOSTLINK/1 SHELL <profile> <shell> files-v1
  single-owner-v1`, which carries version and feature negotiation.
- **Results can reach the wrong request.** Execution ids restart at 1 on each
  connection, and the JavaScript bootstrap sends every result on its current
  socket. An execution that finishes after a reconnect can therefore resolve a
  different request with the same id on the new connection. (The Python
  bootstrap already keeps the receiving socket with each request.)

| HostLink/1 | HostLink/2 | Standard |
|---|---|---|
| Version in a handshake line | WebSocket subprotocol `hostlink.v2` | RFC 6455 `Sec-WebSocket-Protocol` |
| Newline-delimited JSON on a byte stream | One JSON message per WebSocket text message | RFC 6455 messages |
| Per-type correlation and status fields | JSON-RPC 2.0 requests, responses, notifications, error objects | JSON-RPC 2.0 (as used by MCP and LSP) |
| Base64 bytes inside JSON | WebSocket binary messages with a 5-byte header | RFC 6455 binary messages |
| No cancellation | `$/cancelRequest`, best effort | LSP convention |

## Layers

```
           Host public API (host.profiles, host.run, files)
                              │
                     HostLink endpoint          ← request table, channels, timeouts,
                              │                    error mapping, cleanup
               ┌──────────────┴──────────────┐
        JSON-RPC control              binary channels
               └──────────────┬──────────────┘
                 WebSocket messages (ws)  ·  HTTPS long-poll (Wolfram)
                              │
                        remote client
```

The protocol layer only encodes and routes messages. Lifetimes, timeouts,
backpressure and cleanup belong to the endpoint layer, which already owns them
in HostLink/1.

## Clients

All of them change in one step:

| Client | File | WebSocket | Notes |
|---|---|---|---|
| Host server | `host/link/rpc.mjs`, `host/link/server.mjs`, `host/profiles/file-ops.mjs`, `host/link/endpoint.mjs` | `ws` message API | `websocket-stream.mjs` is deleted |
| PowerShell shell | `host/link/scripts/connect.ps1.tmpl` | .NET `ClientWebSocket` | `Options.AddSubProtocol`, binary messages |
| POSIX shell | `connect.sh.tmpl` + `websocket-bridge.py` | hand-written, Python stdlib only | subprotocol header, opcode 2 |
| Windows native (cmd, WinPE/WinRE) | `host/link/native/hostlink-windows.c` | WinHTTP | rebuilt here with MinGW as `windows-x86_64.v4.exe` |
| macOS native | `host/link/native/hostlink-darwin.m` | `NSURLSessionWebSocketTask` | built on a Mac as `darwin-arm64.v4` and `darwin-x86_64.v4` |
| JavaScript execution | `host/link/exec-bootstrap.mjs` | built-in `WebSocket` | `new WebSocket(url, ["hostlink.v2"])` |
| Python execution | `host/link/exec-python-bootstrap.mjs` | hand-written, Python stdlib only | as the POSIX bridge |
| Wolfram execution | `host/link/exec-wolfram-bootstrap.mjs`, `host/link/http-exec.mjs` | none: HTTPS long-poll | see Wolfram |

**macOS without Python.** The `darwin-*.v3` binaries spoke HostLink/1 and are
deleted; `darwin-*.v4` replace them and are built on a Mac. A server without
them makes `connect.sh` on a Mac without a working `python3` stop with a
message. Through the Cloudflare-proxied origin every client is slow (Python
and native alike, IPv4 and IPv6: about a second per short command, and from
some networks stalled transfers), so clients should use a LAN or direct origin
where they can.

**Figma.** The Figma bridge borrows HostLink/1's newline-delimited codec
(`#host/link-message.mjs`) for its plugin connection. It moves to one JSON
message per WebSocket message as well (`host-elevated/figma/bridge.mjs` and
`plugin/ui.html`), so `link-message.mjs` can be deleted. Its messages stay its
own; it does not adopt JSON-RPC.

The Host-internal open (`Upgrade: hostlink` at `/__host-link/open`,
`host/link/proxy.mjs`, the `HOSTLINK/1 READY <shell>` line) never leaves the
machine. It keeps its shape; only its prefix becomes `HOSTLINK/2`.

## Connection

1. The client opens `wss://<origin>/host-link/connect` offering the
   subprotocol `hostlink.v2`. A request without it is refused before the
   upgrade with `426 Upgrade Required` and a body naming `hostlink.v2`, so an
   old bootstrap fails visibly instead of hanging.
2. The client's first message is a `hostlink.hello` request:

   ```json
   {"jsonrpc":"2.0","id":1,"method":"hostlink.hello","params":{
     "profile":"lab-pc","kind":"shell","shell":"pwsh",
     "client":{"name":"connect.ps1","version":"2"}}}
   ```

   `kind` is `shell` or `exec`; an `exec` hello names `language`
   (`javascript`, `python`) instead of `shell`. The answer is
   `{"result":{"session":"<id>"}}` or `-32602` for invalid params (such as a
   bad profile name). The client sends nothing else before the answer; the
   server closes a connection whose first message is anything else.
3. A newer hello for the same profile name replaces the older connection, for
   every kind, as today. The older connection gets `hostlink.replaced`, its
   pending requests fail as they do now, and it exits without reconnecting.
   Ordinary network loss still reconnects.
4. Messages are JSON-RPC 2.0, one per WebSocket text message, at most 8 MiB
   (set as `ws` `maxPayload`). Batches are not used. Liveness stays on
   WebSocket ping/pong.

What HostLink/1 negotiated as features is the baseline: every shell client has
the file channel and replacement ownership. The fallback that turned file
writes into shell commands for clients without the file channel is deleted.

## Ids and channels

- Each sender numbers its own requests from 1 upward within one connection, as
  JSON-RPC intends; ids are never reused on that connection. Host ids are
  unsigned 32-bit integers.
- A Host request that moves bytes (`shell.open`, `file.read`, `file.write`)
  uses its JSON-RPC id as the binary channel number. There is no other channel
  namespace.
- A response or binary message for an id that has no open request on that
  connection is dropped: it arrived after a timeout, a cancel or a failure.
- **A response goes back on the connection that carried its request.** Remote
  clients keep the receiving socket with each request and drop the response if
  that socket has closed. They never send it on a newer connection. This fixes
  the JavaScript bug above; Python already worked this way.

## Methods

Host to remote:

| Message | Kind | Params | Result |
|---|---|---|---|
| `shell.open` | request (shell) | `{}` | `{}` once the shell process runs |
| `shell.close` | notification (shell) | `{"channel": n}` | Host closed its side; the remote ends the process tree |
| `file.read` | request (shell) | `{"path": p}` | `{"size": n}` after the bytes |
| `file.write` | request (shell) | `{"path": p, "size": n}` | `{}` after commit |
| `file.remove` | request (shell) | `{"path": p}` | `{}` |
| `exec.run` | request (exec) | `{"source": s}` | `{"value": v, "stdout": s, "stderr": s}` |
| `$/cancelRequest` | notification | `{"id": n}` | see Cancellation |
| `hostlink.replaced` | notification | `{}` | see Connection |

Remote to Host:

| Message | Kind | Params |
|---|---|---|
| `hostlink.hello` | request | see Connection |
| `shell.exit` | notification | `{"channel": n, "status": code}` |

The remote processes the Host's messages for one channel in the order they
arrive. Independent requests (several `exec.run`, several file transfers) may
run concurrently and answer in any order, as today.

## Bytes

Shell and file bytes travel as WebSocket binary messages:

```
byte 0      kind: 1 = shell data, 2 = file data
bytes 1-4   channel (the request id), unsigned 32-bit big-endian
bytes 5-    payload, at most 64 KiB (HostLink/1's file chunk size)
```

### Shells

Host chooses the channel, so it can pipeline:

```
Host → remote   shell.open          id 7
Host → remote   binary(1, 7, input)          (may follow at once)
remote → Host   result {}           id 7
remote → Host   binary(1, 7, output)
remote → Host   shell.exit {channel: 7, status: 0}
```

- The remote reads input for channel 7 only after it has handled
  `shell.open` 7. If the shell started, input goes to it; if not, the remote
  answers error 5 and discards input for that channel.
- The remote sends no output for a channel before its result, and none after
  its `shell.exit`.
- `shell.close` from Host, a connection loss, or a cancel of `shell.open` all
  end the process tree, as in HostLink/1. The remote answers a `shell.close`
  with `shell.exit` once the shell has ended.
- **The channel outlives its request.** The `shell.open` id names the channel,
  but the request ends with its answer, which only says the shell started. The
  channel stays open until `shell.exit` or `shell.close`, and Host keeps it in
  a channel table apart from the request table. A second `shell.open` for a
  live channel is refused with error 5.

### File writes

The remote writes to a temporary file in the target's directory and commits by
atomic replace.

| Case | Behavior |
|---|---|
| `size` is 0 | Commit an empty file at once and answer |
| The temporary file cannot be opened | Answer error 3 at once; drop the bytes that follow for that channel. Host stops sending when it sees the error |
| Exactly `size` bytes received | Commit and answer `{}`; the write is finished |
| A chunk that takes the total past `size` | Error 6; delete the temporary file |
| Data for a write that already committed, failed or was cancelled | Dropped without an answer: the request is over, so the bytes are late, not a violation |
| Cancelled, or the connection is lost, before all bytes arrive | Delete the temporary file; the original file is untouched |

### File reads

| Case | Behavior |
|---|---|
| File missing | Error 2, no bytes |
| Bytes sent, then the read fails | Error 3; Host discards the bytes it collected |
| Result `size` differs from the bytes Host received | Host treats it as error 6 |
| Cancelled | The remote stops between chunks and answers `-32800` |

## Backpressure

Host sends control and data differently:

- **Control messages** (JSON-RPC requests, responses, notifications) are sent at
  once.
- **Data** (file chunks, shell input) is sent one chunk at a time: each send
  resolves from the `ws.send` callback, once the socket has taken the chunk,
  and only then is the next chunk read. No timer polls `bufferedAmount`, and a
  sender never holds more than one chunk beyond what the socket has taken.
  Shell input pauses the local console proxy while a chunk is outstanding, so
  nothing piles up upstream either.
- A blocked send takes an `AbortSignal`: cancelling its request, a timeout, or
  the connection closing rejects it at once.
- **Order per channel.** Each channel has a lane, a promise chain that the
  channel's data sends and its own control messages (such as `shell.close`)
  join, so a close never overtakes queued input. Different channels do not wait
  for each other.

Because chunks are small, control messages and other channels' data slip in
between them, and order within one channel stays intact. This keeps HostLink/1's
wait for `drain` on file writes, extends it to shell input, and needs no
scheduler or per-channel window.

Remote clients send their own data the same way their WebSocket API allows:
awaiting `SendAsync` in PowerShell, blocking `sendall` in Python, synchronous
WinHTTP sends, NSURLSession completion handlers, and `bufferedAmount` in the
browser.

Not covered, as today: a slow consumer on the Host side of a shell channel
(the local console proxy) does not slow the remote. Pausing the WebSocket would
stall every channel, so this stays out of the first version.

## Timeouts and cancellation

Timeouts stay Host-local and keep their current values: a file transfer fails
after 60 s without progress, an execution after its `timeoutMs` (60 s by
default). On a timeout Host rejects as today, sends `$/cancelRequest`, and
forgets the id, so a late answer is dropped.

`$/cancelRequest` is best effort:

| Request | What the remote does |
|---|---|
| `file.read`, `file.write` | Stops between chunks and cleans up; answers `-32800` |
| `shell.open` | Ends the process tree; answers `-32800` |
| `exec.run`, JavaScript | Cannot interrupt running code; the result is still sent and Host drops it |
| `exec.run`, Python | Cannot safely stop a worker thread; same as JavaScript. The bootstrap keeps running in the paste site's own process, with its globals and dispatcher |

Rules:

- `-32800` means the work really stopped. Otherwise the request finishes
  normally, and a result for a forgotten id is dropped.
- Cancelling never undoes side effects that already happened.

## Errors

Wire errors are JSON-RPC error objects. Codes outside JSON-RPC's reserved
range:

| Code | Meaning |
|---|---|
| 1 | The executed code raised; `data` is `{stdout, stderr, error: {name, message, stack}}`, with the output produced before the error |
| 2 | Path not found |
| 3 | Other file or I/O failure; `data.os` holds the OS error code |
| 5 | The shell process could not start |
| 6 | Protocol violation (more bytes than declared, size mismatch) |

Standard codes: `-32601` unsupported method, `-32602` invalid params,
`-32800` cancelled.

The endpoint maps wire answers to the results the Host API returns today, so
callers see no difference:

| Wire | Host API |
|---|---|
| `exec.run` result | resolves `{status: 0, stdout, stderr, value}` |
| `exec.run` error 1 | resolves `{status: 1, stdout, stderr, error}`, as HostLink/1 did |
| `file.read` error 2 with `missingOk` | resolves `null` |
| Other file errors | reject, with the remote's message |
| Connection lost, replaced, protocol error | reject, as today |
| Timeout | rejects with the current timeout message |

## Wolfram over HTTPS long-poll

`/host-link/exec-http` keeps its shape: register, then several concurrent poll
lanes, each request held up to 15 s.

- **Register:** `POST` with a `hostlink.hello` request in the body
  (`"kind":"exec","language":"wolfram"`). The response is the JSON-RPC answer
  and carries the session in the `HostLink-Session` header.
- **Poll:** `POST` with `HostLink-Session`. The body is empty or holds one
  JSON-RPC response to an earlier `exec.run`. The response is `200` with one
  JSON-RPC request, or `204` when 15 s pass with nothing to send.
- **Gone sessions** are told apart, because only some of them should come back:
  - `410 {"reason":"replaced"}` or `410 {"reason":"closed"}`: a newer
    registration took the name, or the session was closed. The bootstrap stops
    for good. Host remembers the last 256 retired sessions to answer this.
  - `404`: Host does not know the session, because it expired after 60 s idle
    or the server restarted. The bootstrap registers again.
  - Network errors and other statuses retry the poll lane.
- **Close:** `DELETE` with `HostLink-Session`.

The HTTP transport carries no binary data; execution results are JSON.

## Host side

- `link/server.mjs` accepts upgrades through `ws` (`WebSocketServer` with
  `handleProtocols` selecting `hostlink.v2`) and works with messages, not a
  byte stream. It checks for `hostlink.v2` itself before `handleUpgrade()`,
  because `ws` does not call `handleProtocols` when no subprotocol is offered.
  `websocket-stream.mjs`, `link-message.mjs`, the handshake-line parser, the
  `files-v1` feature check and the shell-command file fallback are deleted.
- The heartbeat terminates a peer that misses three Pings instead of closing
  it, since a dead peer never answers the close handshake.
- **One request table per connection**, keyed by id, holds everything a request
  needs: kind, resolve/reject, timer, progress (bytes moved, last activity),
  collected read chunks, and the path for diagnostics. It replaces today's
  separate `pending` and `fileRequests` maps, and is what in-flight transfer
  listings and deadline errors read.
- **No JSON-RPC library.** The generic part a library would take over (id
  matching, building and parsing envelopes) is a few dozen lines, while the
  table above has to exist anyway. `json-rpc-2.0` would add a second request
  table beside it.
- Remote bootstraps stay dependency-free; JSON-RPC is only a message shape.
- Python results keep their current serialization, including images and
  `register_serializer`.

## Tests

- The current `host/link/server.test.mjs` scenarios run on v2: several streams
  on one connection, replacement ownership, exact-byte file transfer,
  in-flight transfers named in deadline errors, concurrent executions, Python
  image results.
- `host/link/clients.test.mjs` drives the shell clients this machine can run
  against a scripted Host: the PowerShell bootstrap, the Windows native helper
  and the POSIX Python bridge (its file RPC everywhere, its shells only on
  POSIX). The JavaScript and Python execution bootstraps run in
  `host/link/server.test.mjs`. `host/link/rpc.test.mjs` covers backpressure,
  lanes, interruption and cancellation on the Host side, and
  `host/testing/fake-hostlink-remote.mjs` is the scriptable remote the server
  tests use.
- The Figma bridge tests check that each WebSocket message is one JSON object
  and that newline-joined objects are rejected, not split.
- The macOS native helper and the POSIX bridge's shells were checked by hand
  on a Mac (macOS 15, arm64): runs, concurrent runs, consoles, exact-byte and
  empty files, patch, and missing files, over a LAN origin. The Wolfram bootstrap was checked by hand
  against wolframscript: runs, state across runs, an error result, and stopping
  for good after replacement.
- New cases:
  - a connection without `hostlink.v2` gets `426`;
  - input pipelined right after `shell.open` reaches the shell;
  - a binary file over one chunk arrives byte-exact, and an empty file is
    created;
  - a write with too many bytes fails, and the original file survives a
    cancelled or interrupted write;
  - a cancelled file transfer and a cancelled shell answer `-32800`;
  - an execution that outlives its timeout has its late result dropped, and
    the call still rejects with the timeout message;
  - an execution that finishes after a reconnect does not resolve a request on
    the new connection;
  - an execution error still resolves `{status: 1}` through `host.run`;
  - Wolfram polls get `204` when idle, `410 {reason}` after replacement or
    close, and `404` after a server restart.

## Out of scope

- Rich results as MIME bundles, or Jupyter for Python execution.
- Moving the Python execution bootstrap to HTTPS long-poll.
- Per-channel flow control.
