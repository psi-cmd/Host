# Raw bang cells

First-column bang cells keep commands, file bodies, and V4A patches outside JavaScript string escaping and may be interleaved with ordinary JS. Full forms are:

~~~text
! <profile> run [<target>]
! <profile> console <console-target> [<result-target>]
! <profile> write <path including spaces>
! <profile> patch
! <remote-host-profile> readme [<target>]
! <remote-host-profile> host_apply [<target>]
~~~

Unbound `run`/`console` cells return status/stdout/stderr/error summaries in top-level `unboundResults`. Each cell's stdout+stderr shares 8,000 characters, all unbound cells share 16,000 per apply, and oversized streams are middle-clipped. Bind a result target when later JavaScript needs the full record.

Unbound `readme` and `host_apply` cells preserve the returned text or Host JSON in `unboundResults[].value`. Bound `host_apply` returns the remote Host's original JSON (`id`, `value`, optional `logs`, etc.); remote failures throw and extend the outer Host traceback rather than returning an error value.

A plain target is apply-local; `host.ns.<identifier>` can persist. `run` assigns its full record to the optional target. `console` binds the console object and optionally assigns the command's full record to a separate, different result target.{{#host_shell}} For example:

~~~text
! {{host_shell}} run r
{{host_listing}}
! <EOF>
console.log(r.stdout);
~~~{{/host_shell}}

A full `console` header creates a missing target with `host.open({ on })`, then runs the payload; an existing target must be a Host console on the same profile. `! <target>` reuses an existing console. For persistent `host.ns.*` consoles, `! <target> <result-target>` is the compact reuse-and-bind form; bare local console identifiers use the full profile form when a result binding is needed, avoiding ambiguity with profile syntax. `write` uses the rest of its header as the path and discards the result; `patch` takes one complete V4A patch body. Built-in file profiles resolve relative paths through the Host workspace. HostLink `write`/`patch` currently resolve a relative path in the remote shell's own launch cwd because remote workspace routing is not yet exposed; prefer absolute paths when that distinction matters.

{{#host_admin}}For privileged commands and UAC recovery, read `host.doc("profiles")` before opening an admin console.

{{/host_admin}}Headers and terminators must start in column 1. An opening marker of `n` exclamation marks requires an exactly matching `n`-mark `<EOF>` line, e.g. `!! host-b host_apply r` ends at `!! <EOF>`. All lines between are copied literally, without recursive parsing, rewriting, or executing inner cells; the receiving remote Host independently parses the delivered source. Use longer markers for outer cells and shorter markers inside. For ordinary shells and file writes, payload bytes stay unchanged. Bang scanning precedes JavaScript lexing, so a first-column bang marker inside a comment or template is still protocol syntax. Operations are `run`, `console`, `write`, `patch`, `readme`, and `host_apply`; there is no `shell` alias.

Use the profile from the receiving Host’s `README_FIRST` in place of `<remote-profile>`.

~~~text
!! host-b host_apply r
! <remote-profile> run x
pwd
! <EOF>
return x.stdout;
!! <EOF>
return r.value;
~~~

If an intended complete long cell reports `missing ! <EOF>`, retry the complete cell once: incomplete tool-call generation can lose the terminator. Split only after repeated incomplete delivery or when edits are independently useful; avoid serial wait-and-retry writes by default.
