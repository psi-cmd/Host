# HostLink native helper

`hostlink-darwin.m` is the zero-runtime-dependency fallback used by `connect.sh` on a clean macOS machine when neither `websocat` nor `python3` is installed.

The helper dynamically links Apple's Foundation framework and uses `NSURLSessionWebSocketTask`; it does not bundle TLS or a language runtime. At runtime it only needs macOS 10.15 or newer. It opens the HostLink WebSocket, announces `HOSTLINK/1 CONNECT <profile> sh`, launches `/bin/sh`, and bridges shell bytes in both directions. Reconnection remains the bootstrap script's responsibility.

Build release artifacts on macOS with Xcode Command Line Tools:

```sh
host/native/build-darwin.sh all
```

This writes `host/native-bin/darwin-arm64` and `host/native-bin/darwin-x86_64`. The directory is ignored except for its `.gitignore`; deployment can either place binaries there before Host starts or set `HOST_LINK_NATIVE_DIR` to another artifact directory. Host hashes artifacts at sidecar startup and only advertises helpers that actually exist.

The public bootstrap never installs the helper. It downloads the matching binary to a `mktemp -d` directory, verifies the SHA-256 embedded in the generated script, executes it from that temporary directory, and removes the directory when the bootstrap exits.
