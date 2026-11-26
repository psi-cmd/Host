# Host files and workspace

The README manual covers the workspace, the raw `patch`/`write` preference, `write`/`replace`/`patch` semantics, and where to search. This topic adds routing, projections, and diagnostics.

## Routing

Absolute paths may name a profile when routing is ambiguous, e.g. `host.read({ on: "wsl-ubuntu" }, "/home/me/app/a.ts")`. With the `windows-bash` profile, both `C:/work/app` and Git Bash `/c/work/app` spellings are accepted for Host file and workspace paths.

Flow-local execution adapters provide only their declared capabilities; file access requires `fileOps`. They do not automatically share the Host filesystem or translate another execution world's paths. Pass a custom adapter's cwd explicitly; see `host.doc("profiles")` for file capabilities.

File and capability constructors are asynchronous when they return runtime objects or contents; keep the canonical shape: `const src = await host.read("src/a.ts"); host.ns.dev = await host.open({ on: "windows-bash" }); const cap = await host.elevated.load("name");`.

## Text, bytes, and projection

Base64 is appropriate only when the data is intrinsically encoded that way or exact binary bytes are the subject; use `host.readBytes` / `host.writeBytes` for bytes. `host.read()` may load a whole text file up to the Host file-size cap for internal computation; use `startLine`/`endLine`, UTF-8 `offset`/`length`, or `.seek(...)` when a projection is cheaper, and avoid returning a large raw body when a bounded result is sufficient. Writes and patches return compact metadata.

## Diagnostics

`replace` failures distinguish `HOST_REPLACE_NO_MATCH` from `HOST_REPLACE_AMBIGUOUS_MATCH`. `patch` is Codex V4A; hunk diagnostics distinguish conditions such as `PATCH_NO_HUNK_MATCH` and `PATCH_AMBIGUOUS_HUNK_MATCH` and report the hunk and location without echoing an unbounded patch body: an ambiguous hunk lists each candidate with the line above it, and a missing hunk names the closest partial match and where it diverges. When the same lines occur more than once, start the hunk with `@@ <line>` naming a unique line above the target instead of guessing more context.
