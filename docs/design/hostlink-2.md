# Design: HostLink/2 wire protocol

Status: proposed (2026-12-18). Not implemented.

HostLink/2 replaces the HostLink/1 wire protocol with standard parts. It keeps
what HostLink is for: a one-line bootstrap pasted into a shell, a page, a Python
process or Mathematica connects back to Host through the HTTPS gateway, with
nothing installed and no inbound port on the remote side. It changes only the
bytes on the connection. `host.profiles`, profile behavior and the bootstrap URLs
that agents and users rely on stay as they are.

## Why

HostLink/1 grew one feature at a time and is home-made at every layer:

- **Two framings.** WebSocket already delivers whole messages. HostLink/1
  treats the connection as a byte stream and splits it again into
  newline-delimited JSON (`host/link-message.mjs`).
- **Base64 for every byte.** Shell output and file contents travel as base64
  inside JSON, which adds a third to their size and costs a JSON parse per chunk.
- **A custom request/response protocol.** `execute`/`result`,
  `file.read`/`file.data`/`file.result`, `file.write.open`/`.data`/`.commit`,
  `stream.open`/`.data`/`.end`/`.exit`/`.error` and `control.replaced` each
  invent their own correlation, status and error fields. Status `44` means
  "file not found"; an execution error is `status: 1` plus stderr text.
- **A custom handshake.** After the WebSocket opens, the client sends a text
  line, `HOSTLINK/1 SHELL <profile> <shell> files-v1 single-owner-v1` or
  `HOSTLINK/1 EXEC <profile> <language>`, which the server parses by splitting
  on spaces. Version and feature negotiation live in that line.

The standard answers:

| HostLink/1 | HostLink/2 | Standard |
|---|---|---|
| Version in a handshake line | WebSocket subprotocol `hostlink.v2` | RFC 6455 `Sec-WebSocket-Protocol` |
| Newline-delimited JSON on a byte stream | One JSON message per WebSocket text message | RFC 6455 messages |
| Per-message-type correlation and status fields | JSON-RPC 2.0 requests, responses, notifications and error objects | JSON-RPC 2.0 (as used by MCP and LSP) |
| Base64 bytes inside JSON | WebSocket binary messages with a 5-byte header | RFC 6455 binary messages |
| No cancellation | `$/cancelRequest` notification | LSP convention |

## Clients that must change

Every HostLink client speaks the wire protocol, so all of them move together:

| Client | File | WebSocket | Binary messages and subprotocol |
|---|---|---|---|
| Host server | `host/link-server.mjs`, `host/link-files.mjs` | `ws` | yes |
| PowerShell shell | `host/link-scripts/connect.ps1.tmpl` | .NET `ClientWebSocket` | `Options.AddSubProtocol`, `WebSocketMessageType.Binary` |
| POSIX shell | `connect.sh.tmpl` + `websocket-bridge.py` | hand-written, Python stdlib only | header and opcode 2 are a few lines |
| Windows native (cmd, WinPE/WinRE) | `host/native/hostlink-windows.c` | WinHTTP | `WinHttpAddRequestHeaders`, `WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE`; rebuildable here with MinGW |
| macOS native | `host/native/hostlink-darwin.m` | `NSURLSessionWebSocketTask` | `webSocketTaskWithURL:protocols:`, data messages; **needs a Mac to rebuild** |
| JavaScript execution | `host/link-exec-bootstrap.mjs` | built-in `WebSocket` | `new WebSocket(url, ["hostlink.v2"])` |
| Python execution | `host/link-exec-python-bootstrap.mjs` | hand-written, Python stdlib only | as for the POSIX bridge |
| Wolfram execution | `host/link-exec-wolfram-bootstrap.mjs`, `host/link-http-exec.mjs` | none: HTTPS long-poll | carries the same JSON-RPC messages; no binary needed |

The internal Host-to-Host open (`Upgrade: hostlink` at `/__host-link/open`,
`host/link-proxy.mjs`, the `HOSTLINK/1 READY <shell>` line) never leaves the
machine and is not part of this design.

## Connection

1. The client opens `wss://<origin>/host-link/connect` and offers the
   subprotocol `hostlink.v2`. The server selects it. A client that offers no
   subprotocol is a HostLink/1 client (see Migration).
2. The client's first message is a `hostlink.hello` request:

   ```json
   {"jsonrpc":"2.0","id":1,"method":"hostlink.hello","params":{
     "profile":"lab-pc","kind":"shell","shell":"pwsh",
     "client":{"name":"connect.ps1","version":"2"}}}
   ```

   `kind` is `shell` or `exec`; an `exec` hello names `language`
   (`javascript`, `python`, `wolfram`) instead of `shell`. The server answers
   with `{"result":{"session":"<id>"}}` or an error (invalid profile name,
   ownership refused). Nothing else may be sent before the answer.
3. Messages in both directions are JSON-RPC 2.0, one per WebSocket text message,
   at most 8 MiB (the HostLink/1 limit). Batches are not used. Either side may
   send requests: Host calls the remote to run code and move files; the remote
   calls Host only for `hostlink.hello`.
4. Liveness stays on WebSocket ping/pong, as today.

What HostLink/1 negotiated as features becomes the baseline. Every v2 shell
client has the file channel (`files-v1`) and same-name replacement
(`single-owner-v1`); the legacy lowering of file writes into shell commands is
dropped with v1.

## Methods

Host to remote, shell clients:

| Method | Params | Result |
|---|---|---|
| `shell.open` | `{}` | `{"channel": n}` once the shell process runs |
| `shell.close` (notification) | `{"channel": n}` | — Host closed its side; the remote ends the process tree |
| `file.read` | `{"path": p}` | `{"size": n}` after the bytes (below) |
| `file.write` | `{"path": p, "size": n}` | `{}` after the remote has received `size` bytes and committed by atomic replace |
| `file.remove` | `{"path": p}` | `{}` |

Remote to Host, shell clients:

| Notification | Params |
|---|---|
| `shell.exit` | `{"channel": n, "status": code}` — the shell process ended |

Host to remote, execution clients:

| Method | Params | Result |
|---|---|---|
| `exec.run` | `{"source": s}` | `{"value": v, "stdout": s, "stderr": s}` |

Both kinds:

| Message | Direction | Meaning |
|---|---|---|
| `$/cancelRequest` `{"id": n}` | Host → remote | Abandon request `n`: stop a file transfer, or interrupt an execution where the runtime can. The request still gets a response (error `-32800`, as in LSP). |
| `hostlink.replaced` (notification) | Host → remote | A newer connection owns this profile name: clean up and exit without reconnecting. Replaces `control.replaced`. |

## Bytes

Shell input and output and file contents travel as WebSocket binary messages:

```
byte 0      kind: 1 = shell data, 2 = file data
bytes 1-4   channel, unsigned 32-bit big-endian
bytes 5-    payload, at most 1 MiB
```

- **Shell data.** The channel is the one `shell.open` returned. Host sends
  input; the remote sends output. All shell data on a channel precedes its
  `shell.exit`.
- **File data.** The channel is the JSON-RPC id of the `file.read` or
  `file.write` request; Host allocates ids as integers, so they fit. For a
  read, the remote sends the file's bytes and then the response. For a write,
  Host sends the request and then exactly `size` bytes; the remote then
  commits and responds. `file.write.commit` disappears because the size says
  when the data is complete.

WebSocket keeps message order on one connection, so "bytes first, then the
response" needs no sequence numbers. There is no flow control beyond what
WebSocket and TCP give, which is what HostLink/1 has today.

## Errors

Errors are JSON-RPC error objects. Codes outside the range JSON-RPC reserves:

| Code | Meaning | HostLink/1 |
|---|---|---|
| 1 | The executed code raised. `data` holds `name`, `message`, `stack`, and any `stdout`/`stderr` produced before the error. | `status: 1` with stderr text |
| 2 | Path not found | file `status: 44` |
| 3 | Other file or I/O failure; `data.os` holds the OS error code | other file statuses |
| 4 | Profile owned by a newer connection | connection rejected without a reason |
| 5 | Shell process could not start | `stream.error` |

Standard codes apply as usual: `-32601` for a method the client does not
support, `-32602` for bad params, `-32800` for a cancelled request.

## Wolfram over HTTPS long-poll

`/host-link/exec-http` keeps its shape (register, then POST in a loop, each
request held up to 15 s). The bodies become JSON-RPC: registration posts the
same `hostlink.hello` request; a poll response carries a Host request
(`exec.run`) or nothing; the next POST carries the response. The transport
needs no binary messages, since execution results are JSON.

## Host side

The Host keeps `ws` for the connection and gains a JSON-RPC library for
correlation, responses and errors. `json-rpc-2.0` (npm, 1.8.1) is
transport-agnostic and supports both directions on one connection
(`JSONRPCServerAndClient`), which fits a WebSocket whose either end may send
requests; it replaces the hand-made pending maps in `link-server.mjs`.
`vscode-jsonrpc` (10.0.2) is the heavier alternative from the LSP world; its
transports expect `Content-Length` framing over streams and would need an
adapter. The binary messages are routed by kind and channel outside the
JSON-RPC library.

Remote clients stay dependency-free. JSON-RPC is only a message shape: each
bootstrap builds and matches it in a few lines, as it builds HostLink/1
messages now.

## Migration

1. The server accepts both versions, chosen by the subprotocol: `hostlink.v2`
   goes to the new handler; no subprotocol goes to the current HostLink/1 code
   unchanged.
2. All bootstraps the server serves (`connect.ps1`, `connect.sh`, `connect.cmd`,
   the JavaScript, Python and Wolfram execution bootstraps) switch to v2 in one
   change. They are generated by the server, so a new download is always v2.
3. The Windows native helper is rebuilt here as `windows-x86_64.v4.exe`.
4. The macOS helpers can only be rebuilt on a Mac. Until then `connect.sh`
   falls back to the existing `darwin-*.v3` binaries, which speak HostLink/1,
   when Python 3 is missing on macOS.
5. HostLink/1 is removed once the macOS helpers are rebuilt and no profile has
   connected with v1 for a while; the v2 server logs the protocol version of each
   connection, so that is checkable. Bootstraps already pasted into
   long-running processes keep reconnecting with v1 until then.

## Tests

- The existing `host/link-server.test.mjs` scenarios (several streams on one
  connection, replacement ownership, exact-byte file transfer, in-flight
  transfers named in deadline errors, concurrent executions) run against v2.
- One conformance suite drives every client this machine can run: the
  PowerShell bootstrap, the POSIX bridge under Git Bash or WSL, the Windows
  native helper, and the JavaScript and Python execution bootstraps. A client
  the machine lacks is skipped through `host/testing/requirements.mjs`.
- New cases: a binary file larger than one chunk arrives byte-exact; a
  cancelled read and a cancelled execution both answer `-32800`; a missing
  file answers error 2; a v1 client and a v2 client can hold different
  profiles on the same server at once.

## Open questions

- Whether `exec.run` should also return rich results as MIME bundles
  (`image/png`, `text/html`), as Jupyter does, instead of the current
  serializer output. That belongs with the separate question of using
  Jupyter for Python execution, not with this wire change.
- Whether the Python execution bootstrap should use the HTTPS long-poll
  transport, as Wolfram does, and drop its hand-written WebSocket client. That
  trades latency for one less WebSocket implementation; the POSIX shell bridge
  would keep its own.
