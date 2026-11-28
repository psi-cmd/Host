# HostLink internals

How HostLink and the profile helpers are implemented. Agents get the behavior they rely on from `skills/host-profiles.md` (`host.doc("profiles")`); this document is for people changing the code. Bootstrap endpoints and how the gateway forwards them are in [gateway.md](gateway.md).

## Transport

HostLink is multiplexed, not scheduler-owning. Independent logical operations stay in flight concurrently on one connection; the link correlates messages by request or stream id and imposes no global execution queue. Ordering is preserved only where the logical operation needs it, such as the bytes of one shell stream. A target runtime may still serialize work through its own event loop, UI-thread rule, kernel scheduler or explicit dispatcher.

## Shell profiles

Shell HostLink profiles carry independent `stream.open` / `stream.data` / `stream.end` / `stream.exit` messages on one WebSocket. A one-shot run and a retained console therefore occupy different logical streams instead of borrowing the whole connection, and file payloads never become shell source.

Each stream owns its complete process tree. POSIX/Python and Darwin-native clients create an isolated process group/session; Windows PowerShell and the native Windows helper put the child shell in a kill-on-close Job Object. `stream.end`, timeout or cancellation, connection teardown and normal completion all terminate descendants as well as the top-level shell.

Current bootstraps register with `HOSTLINK/1 SHELL <profile> <shell> files-v1 single-owner-v1`:

- `files-v1` adds `read`, `readBytes`, `write`, `writeBytes` and `patch` through a dedicated chunked file channel; text APIs are UTF-8 views over exact bytes. Older SHELL clients without it keep the legacy `write`/`patch` lowering into shell commands.
- `single-owner-v1` gives same-name shell connections replacement ownership. A newer replacement-aware connection makes Host send `control.replaced` to the older owner, which cleans up its streams and file transfers and exits instead of reconnecting; ordinary network or server loss still reconnects. Once such an owner is connected, an older client without `single-owner-v1` is rejected rather than allowed to take the name back.

Each file transfer uses its own remote temporary file and commits by atomic replace.

## Interactive profiles

WebSocket execution uses independent `execute` / `result` messages correlated by id, so several requests can be outstanding and results may return out of order.

### JavaScript

The bootstrap creates its evaluator closure in the realm where it is pasted. Incoming execute messages are dispatched independently instead of being chained behind a link-level Promise queue; the JavaScript event loop decides actual interleaving. Network reconnect keeps the evaluator while the realm lives.

### Python

The bootstrap captures the paste site's `globals()`/`locals()`. One daemon thread receives network messages, and each execute message is dispatched to its own worker thread by default (`execution_mode: "concurrent-worker-threads"`). stdout/stderr capture is thread-local, so concurrent runs do not take each other's output. A `__hostlink_dispatch__` callable, defined before the bootstrap or installed later, receives a zero-argument callback and becomes the execution world's scheduler boundary.

Final expression values are serialized by the bootstrap (`host/link-exec-python-bootstrap.mjs`); `__hostlink__.register_serializer(type, callable)` adds type-specific conversions that run in the same execution context as the expression. Results travel in one HostLink JSON message limited to 8 MiB, including base64 overhead, which leaves roughly 6 MiB of encoded image bytes.

### Wolfram Language

`exec.wl` uses the generic `/host-link/exec-http` HTTPS long-poll transport instead of a WebSocket. Registration creates one session; the bootstrap then keeps four independent `URLSubmit` poll lanes by default, so several execute requests can be delivered without a link-level queue. It captures `$Context` and `$ContextPath` at bootstrap time. `$HostLink["state"][]` reports the session state and the `pollLanes` count. In Mathematica, Notebook/FrontEnd asynchronous-task scheduling can stop advancing the transport lifecycle after a cell finishes, which is why a package in a persistent kernel is the recommended attachment.

## SSH helper file operations

`host.profiles.helpers.ssh.*` file operations move exact payloads with SCP. Writes upload to a temporary name in the same directory and finish with a short remote rename; remove and rename control commands may use a forced PTY when needed.

## CDP page adapter

`host.profiles.helpers.cdp.page(page)` evaluates through CDP `Runtime.evaluate` with `replMode`, `awaitPromise` and `returnByValue`.
