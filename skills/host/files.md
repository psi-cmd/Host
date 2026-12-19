# Host files and workspace

The README manual covers the workspace, the raw `patch`/`write` preference, `write`/`replace`/`patch` semantics, and where to search. This topic adds routing, projections, and diagnostics.

## Routing

{{#host_windows}}Use drive-letter paths for local files. {{/host_windows}}{{#host_native_posix}}Use POSIX paths for local files.{{/host_native_posix}}{{#host_wsl}}Use an explicit WSL profile for guest paths, e.g. `host.read({ on: "{{host_wsl}}" }, "/home/me/app/a.ts")`.{{/host_wsl}}{{#host_git_bash}} The `windows-bash` profile accepts both `C:/work/app` and Git Bash `/c/work/app` paths.{{/host_git_bash}}

Flow-local execution adapters provide only their declared capabilities; file access requires `fileOps`. They do not automatically share the Host filesystem or translate another execution world's paths. Pass a custom adapter's cwd explicitly; see `host.doc("profiles")` for file capabilities.

File and capability constructors are asynchronous when they return runtime objects or contents; keep the canonical shape: `const src = await host.read("src/a.ts"); {{#host_shell}}host.ns.dev = await host.open({ on: "{{host_shell}}" }); {{/host_shell}}const cap = await host.elevated.load("name");`.

## Text, bytes, and projection

Base64 is appropriate only when the data is intrinsically encoded that way or exact binary bytes are the subject; use `host.readBytes` / `host.writeBytes` for bytes. `host.read()` may load a whole text file up to the Host file-size cap for internal computation; use `startLine`/`endLine`, UTF-8 `offset`/`length`, or `.seek(...)` when a projection is cheaper, and avoid returning a large raw body when a bounded result is sufficient. Writes and patches return compact metadata.

## Diagnostics

`replace` failures distinguish `HOST_REPLACE_NO_MATCH` from `HOST_REPLACE_AMBIGUOUS_MATCH`. `patch` is Codex V4A. An ambiguous hunk (`PATCH_AMBIGUOUS_HUNK_MATCH`) lists each candidate with the line above it. A missing hunk (`PATCH_NO_HUNK_MATCH`) names the closest partial match and where it diverges. When the same lines occur more than once, use `@@ <line text>` to name a unique line above the target. If that anchor has multiple matches in the hunk's search range, `PATCH_AMBIGUOUS_CONTEXT_MATCH` lists the candidate line numbers and the patch leaves the files untouched.
