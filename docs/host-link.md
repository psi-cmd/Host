# HostLink internals

How HostLink and the profile helpers are implemented. Agents get the behavior they rely on from `skills/host/profiles.md` (`host.doc("profiles")`); this document is for people changing the code. See [Gateway forwarding](gateway.md#http-and-websocket-forwarding) for the public route.

## Bootstrap endpoints

Host serves these paths through its loopback HTTP sidecar. The gateway forwards
requests and WebSocket upgrades. Host handles [authentication](#authentication).

```text
/host-link/connect.sh
/host-link/connect.ps1
/host-link/connect.cmd
/host-link/exec.js?profile=<name> # copy/paste JavaScript interactive bootstrap
/host-link/exec.py?profile=<name> # copy/paste Python interactive bootstrap
/host-link/exec.wl?profile=<name> # copy/paste Wolfram Language interactive bootstrap
/host-link/exec-http     # HTTPS long-poll execution transport
/host-link/connect      # WebSocket endpoint
/host-link/bin/<target> # optional native bootstrap helper
```

Run a downloaded script with a profile name, for example `sh connect.sh lab-pc`,
`connect.cmd win-re` or `./connect.ps1 lab-pc`. The shell scripts select a runtime
according to the platform.

- On macOS and Linux, `connect.sh` prefers Python 3 and can fall back to a published
  native helper on macOS. Under Git Bash, MSYS2 or Cygwin it uses the Windows helper
  with `HOSTLINK_SHELL` set to that environment's bash.
- `connect.ps1` uses .NET `ClientWebSocket`. `connect.cmd` uses the native Windows
  helper and works without PowerShell, Node.js or Python.
- For an [interactive profile](#interactive-profiles), paste the appropriate
  `exec.*` bootstrap into the running interpreter. The profile appears in
  `host.profiles.list()` while connected.

The bootstrap scripts derive their HostLink URLs inside Host from the incoming request. `X-Forwarded-Proto` / `X-Forwarded-Host` preserved by the generic gateway proxy take precedence so alternate proxy names keep working. Without forwarded headers, Host falls back to the same canonical `MCP_PUBLIC_ORIGIN` used by MCP and OAuth before falling back to the direct request host.

### Native helpers

Build macOS helpers on a Mac with `host/link/native/build-darwin.sh all` and the
Windows x64 helper with `host/link/native/build-windows.cmd`. Artifacts include
the native protocol version (`darwin-arm64.v5`, `darwin-x86_64.v5` and
`windows-x86_64.v5.exe`). Host scans and hashes helpers in `host/link/native-bin/`
or `HOST_LINK_NATIVE_DIR` on each bootstrap or helper request. It also reads
templates from `host/link/scripts/` on demand. Changes take effect on the next request.

## Transport

The wire protocol is HostLink/2, specified in [design/host-link-2.md](design/host-link-2.md): a WebSocket with the `hostlink.v2` subprotocol, one JSON-RPC 2.0 message per text message, and bytes (shell I/O, file contents) in binary messages that start with a kind byte and a 32-bit channel. The first message is a `hostlink.hello` request naming the profile and its kind. A connection without the subprotocol is refused with HTTP 426; HostLink/1 clients are not accepted. The Host side is `host/link/rpc.mjs` (one request table per connection) and `host/link/server.mjs`.

HostLink is multiplexed, not scheduler-owning. Independent logical operations stay in flight concurrently on one connection; the link correlates messages by request id or channel and imposes no global execution queue. Ordering is preserved only where the logical operation needs it, such as the bytes of one shell stream. A target runtime may still serialize work through its own event loop, UI-thread rule, kernel scheduler or explicit dispatcher.

## Authentication

`host/link/auth.mjs` decides each `hostlink.hello` before the profile is registered; the hello is answered only once the remote is allowed in.

- **Local:** a hello that carries the local token (`localToken` in its params, or `Authorization: Bearer <token>` on its request) needs nothing. The `exec.js`, `exec.py` and `exec.wl` bootstraps fetched with the token embed it in the hello they send. Blender and Houdini connect this way, through the gateway. A loopback source address counts for nothing, because a tunnel on the machine connects from there too. The sidecar listens on `127.0.0.1` as the gateway's internal upstream; clients use the gateway's `/host-link`.
- **Password:** with `HOST_LINK_PASSWORD` set, every forwarded hello carries `password`. The connect scripts ask for it (or read `HOSTLINK_PASSWORD`); `exec.js` uses `globalThis.HOSTLINK_PASSWORD` or a prompt, `exec.py` the environment or `getpass`, `exec.wl` `$HostLinkPassword` or `InputString`. A wrong password is answered with an error and the socket closes with 1008 `authentication failed`; clients stop instead of retrying.
- **Pairing (default):** the hello is held and a `hostlink.pairing` notification gives the remote a six-character code from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, valid for ten minutes, which the remote prints. The operator approves it on this machine with `host.link.approve(code)` or `npm run host:approve -- <code>` (the `/host-link/admin/` routes, which answer only a request with the local token). The hello result then carries `deviceKey`, which the client keeps (in memory, or in a temporary file across `connect.sh` restarts) and sends on reconnect. The sidecar stores a digest per profile name in `.cache/hostlink-devices.json`, so a key only opens its own name and survives a Host restart; `host.link.forget(name)` or `npm run host:approve -- --forget <name>` removes it. A name without a key can be taken only through a new pairing. The code is never logged on the Host side: carrying it from the remote's screen is what ties the approval to that machine. The HTTP execution transport (`exec.wl`) cannot hold a request, so its first hello returns `pairing: { code, ticket }` and it repeats the hello with `pairingTicket` until approved.
- **Open:** `HOST_LINK_PAIRING=false` without a password accepts every hello, as before; the sidecar warns at startup.

The password travels inside the WebSocket, so without TLS anyone on the path can read it, and without TLS a downloaded connect script can be replaced in transit. Serve `/host-link` over HTTPS where the remote can use it.

## Shell profiles

Each shell run or console is a channel on the profile's one WebSocket. Host opens it with a `shell.open` request whose id is the channel number and sends input right behind it without waiting for the answer; output and input travel as kind-1 binary messages, and the channel ends with the remote's `shell.exit` notification or Host's `shell.close`. The channel outlives the `shell.open` request: the answer only says the shell started. A one-shot run and a retained console therefore occupy different channels instead of borrowing the whole connection, and file payloads never become shell source.

Data sends wait until the socket has taken the previous chunk (one chunk in flight per sender, no busy polling), and a blocked send is interrupted when its request is cancelled or the connection drops. Each channel has a lane, so a `shell.close` queued behind input leaves after that input.

Each channel owns its complete process tree. POSIX/Python and Darwin-native clients create an isolated process group/session; Windows PowerShell and the native Windows helper put the child shell in a kill-on-close Job Object. `shell.close`, timeout or cancellation, connection teardown and normal completion all terminate descendants as well as the top-level shell.

Every shell client serves file RPC, so shell profiles have `read`, `readBytes`, `write`, `writeBytes`, `replace` and `patch`; text APIs are UTF-8 views over exact bytes. `file.write {path, size}` is followed by exactly `size` bytes in kind-2 binary messages and commits by itself when the last byte arrives (an empty file commits on the request). A chunk past the declared size fails the write with code 6; data arriving for a write that already committed, failed or was cancelled is dropped. `file.read` answers with the bytes first, then `{size}`, which Host checks. Each write uses its own remote temporary file and commits by atomic replace. A transfer that makes no progress for 60 seconds is cancelled with `$/cancelRequest`.

The newest connection for a profile name owns it. Host sends `hostlink.replaced` to the older owner, which closes its shells and transfers and exits for good instead of reconnecting (exit code 75 for `connect.sh` and the native helpers); ordinary network or server loss still reconnects.

## Interactive profiles

WebSocket execution uses independent `exec.run` requests, so several can be outstanding and results may return out of order. A thrown error is answered with code 1 and `data: {stdout, stderr, error: {name, message, stack}}`, which Host returns as a run result with `status: 1`; other codes are failures of the link itself. A run that times out is cancelled with `$/cancelRequest`, and its late answer is dropped. Each bootstrap sends its answer on the connection the request came from, so a result never reaches a newer connection.

### JavaScript

The bootstrap creates its evaluator closure in the realm where it is pasted. Incoming execute messages are dispatched independently instead of being chained behind a link-level Promise queue; the JavaScript event loop decides actual interleaving. Network reconnect keeps the evaluator while the realm lives.

### Python

The bootstrap captures the paste site's `globals()`/`locals()`. One daemon thread receives network messages, and each execute message is dispatched to its own worker thread by default (`execution_mode: "concurrent-worker-threads"`). stdout/stderr capture is thread-local, so concurrent runs do not take each other's output. A `__hostlink_dispatch__` callable, defined before the bootstrap or installed later, receives a zero-argument callback and becomes the execution world's scheduler boundary.

Final expression values are serialized by the bootstrap (`host/link/exec-python-bootstrap.mjs`); `__hostlink__.register_serializer(type, callable)` adds type-specific conversions that run in the same execution context as the expression. Results travel in one HostLink JSON message limited to 8 MiB, including the base64 overhead of image values, which leaves roughly 6 MiB of encoded image bytes.

### Wolfram Language

`exec.wl` uses the generic `/host-link/exec-http` HTTPS long-poll transport instead of a WebSocket. Registration posts a `hostlink.hello` and gets a session id, which every later request carries in the `HostLink-Session` header. A poll body is the JSON-RPC answer to the previous request (or empty); the reply is the next `exec.run` request (200), nothing yet (204), `410 {reason}` when the session was replaced or closed (the kernel stops for good), or 404 when the session is unknown, as after expiry or a server restart (the kernel registers again). `DELETE` closes the session. The bootstrap keeps four independent `URLSubmit` poll lanes by default, so several execute requests can be delivered without a link-level queue. It captures `$Context` and `$ContextPath` at bootstrap time. `$HostLink["state"][]` reports the session state and the `pollLanes` count. In Mathematica, Notebook/FrontEnd asynchronous-task scheduling can stop advancing the transport lifecycle after a cell finishes, which is why a package in a persistent kernel is the recommended attachment.

## SSH helper file operations

`host.profiles.helpers.ssh.*` file operations move exact payloads with SCP. Writes upload to a temporary name in the same directory and finish with a short remote rename; remove and rename control commands may use a forced PTY when needed.

## CDP page adapter

`host.profiles.helpers.cdp.page(page)` evaluates through CDP `Runtime.evaluate` with `replMode`, `awaitPromise` and `returnByValue`.
