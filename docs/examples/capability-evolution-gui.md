# Improving Host's GUI capability from execution history

On December 7, 2026, an agent investigated why other agents wrote custom Windows UI Automation and Win32 scripts instead of using Host's built-in GUI interfaces. A second flow implemented and tested the resulting improvements. The diagnosis contains eight applies and the implementation contains ten.

## Execution trace

Each numbered block pairs one historical `host_apply` payload with its selected output. Flow labels distinguish separate execution contexts. Each flow reuses its own ID. The surrounding prose explains decisions and omitted applies. Source and output are abridged, and private identifiers and paths are replaced by placeholders. This is an edited trace, not a replayable script.

> **Diagnosis apply 1 omitted:** Read the automation contract.

**Apply 2 (diagnosis)** — Classify historical source patterns to identify recurring low-level workarounds.

```js
! windows-bash run r
node --input-type=module <<'JS'
import fs from 'node:fs';
const dir = '.cache/host-apply';
const pats = {
  gui: /\bhost\.gui\b/,
  desktop: /\bhost\.desktop\b/,
  cdp: /\bhost\.cdp\b/,
  browser: /\bhost\.browser\b/,
  uia: /UIAutomationClient|AutomationElement|pywinauto|uiautomation\b|UIAutomationCore/i,
  // [omitted] Broader Win32 and screenshot patterns.
};
// [omitted] Load logs, group by period and count matches.
JS
! <EOF>
// [omitted] Return classification results.

/* Output (abridged source-pattern counts)
Older cohort: 4906 applies
host.gui: 4
host.desktop: 1
Win32 pattern: 43
*/
```

These counts are not exclusive operation counts and do not establish that all low-level calls were unnecessary. They identify behavior worth investigating.

> **Diagnosis applies 3–7 omitted:** Inspect the implementation, documentation and representative flows. A historical RegExp window selector returned no matches despite a lower-level handle finding the window.

**Apply 8 (diagnosis)** — Compare exact strings, cross-VM regular expressions and the RPC representation.

```js
// [omitted] Read relevant runtime and GUI implementation source.
const a = await Promise.allSettled([
  host.gui.windows({title:"Open File"}),
  host.gui.windows({title:/^Open File$/}),
  host.desktop.windows({title:/^Open File$/}),
  host.gui.windows({
    title:{__hostRegExp:{source:"^Open File$",flags:""}}
  })
]);
return {
  // [omitted] Source evidence.
  tests:a.map((x,i)=>({
    i,status:x.status,count:x.value?.length,error:x.reason?.message
  }))
};

/* Output (selected output)
tests: [
  { "i": 0, "status": "fulfilled", "count": 1 },
  { "i": 1, "status": "fulfilled", "count": 0 },
  { "i": 2, "status": "fulfilled", "count": 0 },
  { "i": 3, "status": "fulfilled", "count": 1 }
]
*/
```

The internal RPC representation is a diagnostic control, not a recommended public API. The source showed `instanceof RegExp` at the worker boundary. A RegExp from the apply VM belongs to another JavaScript realm and could be misidentified. This is an implementation defect, not just a documentation problem.

> **Implementation applies 1–8 omitted:** Inspect the worker and runtime; replace realm-sensitive checks with `util.types.isRegExp`, improve physical and semantic input APIs, update usage indexing and agent-facing guidance, and add a cross-VM regression test. The first test patch fails and the next corrects it.

**Apply 9 (implementation)** — Run the GUI, history, documentation and export regression tests.

```js
const r = await host.run({
  on:"windows-bash", cwd:repository,
  timeoutMs:24000, maxOutputChars:5000
}, "node --test host/automation/gui.test.mjs host/apply/log.test.mjs " +
   "host/docs.test.mjs host/export-readme-first.test.mjs; " +
   "git diff --check -- host/automation/gui.mjs host/automation/desktop.mjs " +
   "host/automation/gui-worker/worker.mjs host/automation/gui.test.mjs host/apply/log.mjs " +
   "host/apply/log.test.mjs skills/host/README.md skills/host/automation.md");
return {status:r.status,stdout:r.stdout,stderr:r.stderr};

/* Output (selected stdout)
tests 28
pass 28
fail 0
skipped 0
*/
```

**Apply 10 (implementation)** — Verify the corrected selectors in a new Host VM with a live GUI worker.

```js
const rs = await Promise.allSettled([
  host.run({
    on:"windows-bash", timeoutMs:18000, maxOutputChars:6000
  }, /* [omitted] Start a fresh runtime and compare exact/RegExp selectors. */
      liveProbeCommand),
  // [omitted] Repository audit command.
]);
// [omitted] Return labeled command results.

/* Output (selected live-probe stdout)
{
  "title": "Open File",
  "exact": true,
  "regex": true,
  "desktop": true,
  "role": "Window",
  ...
}
*/
```

The accompanying repository audit reported unrelated pre-existing worktree and branch issues; the test is not proof of a clean repository.

## What this flow demonstrates

Centralized execution history enables an evidence-driven loop: observe actual behavior, identify workarounds, reproduce a defect, improve the implementation and agent instructions, and validate the result. The case establishes improved selector behavior, not a measured reduction in later custom-script usage. The optimization was performed explicitly by agents and the operator, not autonomously by Host.

[Back to examples](README.md) · [Back to Host](../../README.md)
