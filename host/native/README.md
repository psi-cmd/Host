# HostLink native helper

`hostlink-darwin.m` is the zero-runtime-dependency fallback used by `connect.sh` on a clean macOS machine when Python 3 is unavailable.

The helper dynamically links Apple's Foundation framework and uses `NSURLSessionWebSocketTask`; it does not bundle TLS or a language runtime. At runtime it only needs macOS 10.15 or newer. It opens one HostLink WebSocket, announces `HOSTLINK/1 SHELL <profile> sh files-v1 single-owner-v1`, multiplexes logical `stream.open/data/end/exit` messages, and services the chunked binary file RPC on the same connection. Each logical stream launches `/bin/sh` with `posix_spawn(... POSIX_SPAWN_SETPGROUP ...)`, owns that complete process group, and terminates the group on stream teardown, so independent Host runs/consoles can remain in flight concurrently without leaving descendants behind after cancellation. `control.replaced` terminates the helper with the bootstrap's permanent-replacement exit code so the wrapper does not reconnect; ordinary transport failures still reconnect.

Build release artifacts on macOS with Xcode Command Line Tools:

```sh
host/native/build-darwin.sh all
```

This writes protocol-versioned `host/native-bin/darwin-arm64.v3` and `host/native-bin/darwin-x86_64.v3`. Host intentionally ignores older helpers when serving the multiplexed protocol, so a client without the current `files-v1` capability cannot be mistaken for a binary-file-capable helper. The directory is ignored except for its `.gitignore`; deployment can either place v3 binaries there before Host starts or set `HOST_LINK_NATIVE_DIR` to another artifact directory. Host hashes artifacts at sidecar startup and only advertises architectures whose matching v3 artifact actually exists.

The public bootstrap never installs the helper. It downloads the matching binary to a `mktemp -d` directory, verifies the SHA-256 embedded in the generated script, executes it from that temporary directory, and removes the directory when the bootstrap exits.
