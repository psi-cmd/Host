# Repairing a remote Host Link connection

On November 19, 2026, an agent investigated a stale remote Linux connection while a second Host Link profile remained available. The surviving link enabled remote diagnosis and connector replacement, alongside local Host implementation changes. The principal repair flow contains 33 applies.

## Execution trace

Each numbered block pairs one historical `host_apply` payload with its selected output. All calls reuse the flow ID obtained from `README_FIRST()`. The surrounding prose explains decisions and omitted applies. Source and output are abridged, and private identifiers and paths are replaced by placeholders. This is an edited trace, not a replayable script.

**Apply 1** — Discover the available remote execution profiles.

```js
const doc = await host.profiles.doc();
const list = await host.profiles.list();
return {
  remote: list.filter(p => p.on.startsWith(profilePrefix)),
  doc: String(doc).slice(0, 1000)
};

/* Output (selected output)
{
  "remote": [
    { "on": "<working-profile>", "connected": true, ... }
  ],
  "doc": "..."
}
*/
```

> **Applies 2–13 omitted:** Inspect both remote connectors, terminate the identified obsolete connector while preserving the working one, inspect the local transport and bootstrap implementation, patch server and client heartbeat handling, and write regression tests.

**Apply 14** — Test the heartbeat implementation.

```js
const r = await host.run({
  on: 'windows-bash', cwd: repository,
  timeoutMs: 24000, maxOutputChars: 14000
}, 'node --test host/link/heartbeat.test.mjs host/link/server.test.mjs');
return {status:r.status,stdout:r.stdout,stderr:r.stderr,error:r.error};

/* Output (selected output)
status: 1
tests 15
pass 13
fail 1
skipped 1
*/
```

The initial test failure shows why heartbeat handling also needs to interrupt a blocking receive reliably.

> **Applies 15–18 omitted:** Improve test diagnostics, reproduce the failure and add bounded receive polling in the Python bridge.

**Apply 19** — Repeat the combined regression suite.

```js
const r = await host.run({
  on: 'windows-bash', cwd: repository,
  timeoutMs: 23000, maxOutputChars: 12000
}, 'node --test host/link/heartbeat.test.mjs host/link/server.test.mjs');
return {status:r.status,stdout:r.stdout,stderr:r.stderr,error:r.error};

/* Output (selected output)
status: 0
tests 15
pass 14
fail 0
skipped 1
*/
```

The skipped test is platform-specific POSIX process-group cancellation. The agent now needs to establish actual connectivity, not merely test success.

> **Applies 20–27 omitted:** Inspect local deployment, attempt a remote download, encounter a write failure in the remote home directory, stage the connector in a temporary directory and launch a temporary test profile.

**Apply 28** — Verify that the temporary profile is registered and responds to commands.

```js
await new Promise(r => setTimeout(r, 2200));
const p = (await host.profiles.list())
  .filter(x => x.on.startsWith(profilePrefix));
const r = await host.run({
  on: testProfile, timeoutMs: 6000, maxOutputChars: 800
}, 'echo ping-pong-ok; hostname');
return {
  profiles: p.map(x => ({on:x.on,connected:x.connected})),
  ping: {status:r.status,stdout:r.stdout,stderr:r.stderr,error:r.error}
};

/* Output (selected output)
profiles: <working-profile> connected=true
          <test-profile> connected=true
ping: status=0
stdout: ping-pong-ok
        <remote-host>
*/
```

> **Applies 29–32 omitted:** Use the temporary connection to launch the updated regular connector, verify it is reachable, remove the temporary connector and check the local source changes.

**Apply 33** — Verify the regular connector after replacement.

```js
const profiles = (await host.profiles.list())
  .filter(p => p.on.startsWith(profilePrefix));
const r = await host.run({
  on: workingProfile, timeoutMs: 6000, maxOutputChars: 1300
}, 'printf "host="; hostname; ' +
   /* [omitted] Inspect connector process and storage. */ '');
return {
  profiles: profiles.map(x => ({name:x.on,connected:x.connected})),
  probe: {status:r.status,stdout:r.stdout,stderr:r.stderr,error:r.error}
};

/* Output (selected output)
profiles: [{ name: "<working-profile>", connected: true }]
probe: status=0, stdout="host=<remote-host> ..."
*/
```

## What this flow demonstrates

A surviving link enables recovery of another link, and a temporary profile maintains access during connector replacement. The agent works across Windows-side source and a remote Linux system within one flow. The tests validate heartbeat changes and the remote probe validates connectivity; they do not establish that every deployed server had already restarted with the new implementation. Outer apply success does not imply that all nested operations succeeded.

[Back to examples](README.md) · [Back to Host](../../README.md)
