# Raw bang cells

First-column bang cells keep commands, file bodies, and V4A patches outside JavaScript string escaping and may be interleaved with ordinary JS. Full forms are:

~~~text
! <profile> run [<target>]
! <profile> console <console-target> [<result-target>]
! <profile> write <path including spaces>
! <profile> patch
~~~

Unbound `run`/`console` cells return status/stdout/stderr/error summaries in top-level `unboundResults`. Each cell's stdout+stderr shares 8,000 characters, all unbound cells share 16,000 per apply, and oversized streams are middle-clipped. Bind a result target when later JavaScript needs the full record.

A plain target is apply-local; `host.ns.<identifier>` can persist. `run` assigns its full record to the optional target. `console` binds the console object and optionally assigns the command's full record to a separate, different result target. For example:

~~~text
! windows-pwsh run r
$x = Get-ChildItem 'C:\Program Files'
$x | Select-Object -First 3
! <EOF>
console.log(r.stdout);
~~~

A full `console` header creates a missing target with `host.open({ on })`, then runs the payload; an existing target must be a Host console on the same profile. `! <target>` reuses an existing console. For persistent `host.ns.*` consoles, `! <target> <result-target>` is the compact reuse-and-bind form; bare local console identifiers use the full profile form when a result binding is needed, avoiding ambiguity with profile syntax. `write` uses the rest of its header as the path and discards the result; `patch` takes one complete V4A patch body. Built-in file profiles resolve relative paths through the Host workspace. HostLink `write`/`patch` currently resolve a relative path in the remote shell's own launch cwd because remote workspace routing is not yet exposed; prefer absolute paths when that distinction matters.

For privileged commands and UAC recovery, read `host.profiles.doc()` before opening an admin console.

Headers and the exact terminator line `! <EOF>` must start in column 1. Payload text is preserved literally rather than JS-escaped, so a literal `! <EOF>` line cannot occur inside it. Bang scanning precedes JavaScript lexing, so a first-column bang marker inside a comment or template is still protocol syntax. Operations are exactly `run`, `console`, `write`, and `patch`; there is no `shell` alias.

If an intended complete long cell reports `missing ! <EOF>`, retry the complete cell once: incomplete tool-call generation can lose the terminator. Split only after repeated incomplete delivery or when edits are independently useful; avoid serial wait-and-retry writes by default.
