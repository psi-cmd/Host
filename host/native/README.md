# HostLink native helpers

HostLink has native zero-runtime helpers for clean recovery/minimal environments as well as normal machines.

## macOS

`hostlink-darwin.m` is the fallback used by `connect.sh` when Python 3 is unavailable. It dynamically links Apple's Foundation framework and uses `NSURLSessionWebSocketTask`; no Python, Homebrew, Xcode, or bundled TLS/runtime is required on the target. The helper speaks HostLink/2 (`docs/design/hostlink-2.md`): it registers as a `sh` shell profile, multiplexes shell channels, and serves file RPC. Each stream owns a process group so teardown also terminates descendants.

Build the Darwin artifacts on macOS with Xcode Command Line Tools:

```sh
host/native/build-darwin.sh all
```

This writes `host/native-bin/darwin-arm64.v4` and `host/native-bin/darwin-x86_64.v4`.

Through a Cloudflare-proxied origin the helper is slow: each message takes a second or more and file transfers can stall, although the HostLink logic is the same one that answers in tens of milliseconds over a LAN `ws://` origin. The Python bridge does not show this on the same path. Use a LAN or direct origin for the native macOS client.

## Windows / WinPE / WinRE

`hostlink-windows.c` is the native x64 Windows client used by `connect.cmd`. It does not require PowerShell, Node.js, Python, or .NET. The built helper imports only Windows system DLLs (`KERNEL32`, `WINHTTP`, and the CRT), uses WinHTTP WebSocket transport, and launches `cmd.exe` logical shells inside kill-on-close Job Objects.

It speaks HostLink/2 as a `cmd` shell profile, so a WinPE/WinRE profile has `run`, `console`, exact-byte file read/write, and patch support even when PowerShell is absent.

With MinGW-w64 GCC available, build it from cmd with:

```bat
host\native\build-windows.cmd
```

This writes `host/native-bin/windows-x86_64.v4.exe`. Set `CC` or `HOST_LINK_NATIVE_OUT` to override the compiler or output directory.

## Serving and bootstrap behavior

`host/native-bin/` is the default helper directory; `HOST_LINK_NATIVE_DIR` may point elsewhere. Host scans that directory on each helper/bootstrap request and hashes the current artifact at request time. Adding or replacing a protocol-versioned helper therefore does not require restarting the Host sidecar.

Bootstrap templates under `host/link-scripts/` are also read on demand, so changes to `connect.sh`, `connect.ps1`, `connect.cmd`, or the embedded Python bridge take effect on the next HTTP request without a Host restart.

The public bootstrap does not install helpers system-wide. POSIX bootstrap downloads to a temporary directory and verifies the advertised SHA-256. `connect.cmd` first accepts `HOSTLINK_EXE` or a helper placed next to the script, otherwise downloads the current `windows-x86_64` helper using `curl.exe` or `certutil.exe` and verifies SHA-256 when `certutil.exe` is available.
