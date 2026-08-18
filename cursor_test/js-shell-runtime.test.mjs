import assert from "node:assert/strict";
import test from "node:test";
import {
  closeAllHostSessions,
  HOST_KIND,
  HostEditError,
  normalizeSpawnProfile,
  runHostEdit,
} from "../js-shell-runtime.mjs";

function cdAndPwdLine(marker) {
  return HOST_KIND === "windows"
    ? `New-Item -ItemType Directory -Force -Path (Join-Path $HOME '${marker}') | Out-Null; Set-Location (Join-Path $HOME '${marker}'); (Get-Location).Path`
    : `mkdir -p ~/${marker} && cd ~/${marker} && pwd`;
}

function pwdLine() {
  return HOST_KIND === "windows" ? "(Get-Location).Path" : "pwd";
}

test("runHostEdit allocates a flow id and wraps the return value", async () => {
  try {
    const result = await runHostEdit("return { ok: true, kind: host.kind, flow: host.id };");
    assert.match(result.id, /^h[0-9a-f]{8}$/);
    assert.equal(result.value.ok, true);
    assert.equal(result.value.kind, HOST_KIND);
    assert.equal(result.value.flow, result.id);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.run is one-shot: cwd does not continue to the next run", async () => {
  const marker = `js-oneshot-${Date.now()}`;
  try {
    const result = await runHostEdit(
      HOST_KIND === "windows"
        ? `
await host.run("New-Item -ItemType Directory -Force -Path (Join-Path $HOME '${marker}') | Out-Null; Set-Location (Join-Path $HOME '${marker}')");
const here = await host.run("(Get-Location).Path");
return { stdout: here.stdout, status: here.status };
`
        : `
await host.run("mkdir -p ~/${marker} && cd ~/${marker}");
const here = await host.run("pwd");
return { stdout: here.stdout, status: here.status };
`,
    );
    assert.equal(result.value.status, 0);
    assert.doesNotMatch(String(result.value.stdout), new RegExp(marker));
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.ns.console persists cwd; host.ns bag persists; JS locals do not", async () => {
  const marker = `js-ns-${Date.now()}`;
  try {
    const first = await runHostEdit(
      `
n = 41;
host.ns.flag = 7;
const here = await host.ns.console.run(${JSON.stringify(cdAndPwdLine(marker))});
return { n, flag: host.ns.flag, stdout: here.stdout, status: here.status };
`,
    );
    assert.equal(first.value.n, 41);
    assert.equal(first.value.flag, 7);
    assert.equal(first.value.status, 0);
    assert.match(String(first.value.stdout), new RegExp(marker));

    const second = await runHostEdit(
      `
const here = await host.ns.console.run(${JSON.stringify(pwdLine())});
return { nType: typeof n, flag: host.ns.flag, stdout: here.stdout, output: host.ns.console.output };
`,
      { id: first.id },
    );
    assert.equal(second.id, first.id);
    assert.equal(second.value.nType, "undefined");
    assert.equal(second.value.flag, 7);
    assert.match(String(second.value.stdout), new RegExp(marker));
    assert.match(String(second.value.output), new RegExp(marker));

    const other = await runHostEdit(`return { flag: host.ns.flag, flagType: typeof host.ns.flag };`);
    assert.notEqual(other.id, first.id);
    assert.equal(other.value.flagType, "undefined");
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.open extras close when the apply returns; namespace console does not", async () => {
  try {
    const first = await runHostEdit(`
const sh = await host.open();
await host.ns.console.run(${JSON.stringify(pwdLine())});
const listed = host.list().map((item) => item.id);
return { extraId: sh.id, consoleId: host.ns.console.id, listed };
`);
    assert.ok(first.value.listed.includes(first.value.extraId));
    assert.ok(first.value.listed.includes(first.value.consoleId));

    const second = await runHostEdit(`return host.list().map((item) => item.id);`, { id: first.id });
    assert.equal(second.value.includes(first.value.extraId), false);
    assert.ok(second.value.includes(first.value.consoleId));
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.open hung on host.ns survives; unhung extra does not", async () => {
  const marker = `js-hung-${Date.now()}`;
  try {
    const first = await runHostEdit(`
const kept = await host.open();
const dropped = await host.open();
host.ns.dev = kept;
const here = await kept.run(${JSON.stringify(cdAndPwdLine(marker))});
return { keptId: kept.id, droppedId: dropped.id, stdout: here.stdout, status: here.status };
`);
    assert.equal(first.value.status, 0);
    assert.match(String(first.value.stdout), new RegExp(marker));

    const second = await runHostEdit(
      `
const here = await host.ns.dev.run(${JSON.stringify(pwdLine())});
return { keptId: host.ns.dev.id, stdout: here.stdout, listed: host.list().map((item) => item.id) };
`,
      { id: first.id },
    );
    assert.equal(second.value.keptId, first.value.keptId);
    assert.match(String(second.value.stdout), new RegExp(marker));
    assert.ok(second.value.listed.includes(first.value.keptId));
    assert.equal(second.value.listed.includes(first.value.droppedId), false);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("host.close drops hung consoles on this id", async () => {
  try {
    const first = await runHostEdit(`
const sh = await host.open();
host.ns.dev = sh;
await sh.run(${JSON.stringify(pwdLine())});
return { extraId: sh.id };
`);
    const closed = await runHostEdit(
      `
await host.close();
return { listed: host.list().map((item) => item.id) };
`,
      { id: first.id },
    );
    assert.equal(closed.value.listed.includes(first.value.extraId), false);

    const after = await runHostEdit(
      `return { hasDev: typeof host.ns.dev !== "undefined", listed: host.list().map((item) => item.id) };`,
      { id: first.id },
    );
    assert.equal(after.value.hasDev, false);
    assert.equal(after.value.listed.includes(first.value.extraId), false);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("invalid flow id is rejected", async () => {
  await assert.rejects(() => runHostEdit("return 1;", { id: "../nope" }), HostEditError);
});

test("spawn profile selects kind on run and open; hung profile object works", async () => {
  const other = HOST_KIND === "windows" ? "wsl" : "windows";
  const otherPwd = other === "windows" ? "(Get-Location).Path" : "pwd";
  try {
    const first = await runHostEdit(`
const otherKind = ${JSON.stringify(other)};
const pwd = ${JSON.stringify(otherPwd)};
const shot = await host.run(pwd, { kind: otherKind });
host.ns.proj = { kind: otherKind };
const sh = await host.open(host.ns.proj);
host.ns.other = sh;
const fromOpen = await sh.run(pwd);
return {
  defaultKind: host.kind,
  runStatus: shot.status,
  openKind: sh.kind,
  openStatus: fromOpen.status,
};
`);
    assert.equal(first.value.defaultKind, HOST_KIND);
    assert.equal(first.value.openKind, other);
    assert.equal(first.value.runStatus, 0);
    assert.equal(first.value.openStatus, 0);

    const second = await runHostEdit(`return { kind: host.ns.other.kind, projKind: host.ns.proj.kind };`, {
      id: first.id,
    });
    assert.equal(second.value.kind, other);
    assert.equal(second.value.projKind, other);
  } finally {
    await closeAllHostSessions("test done");
  }
});

test("invalid spawn profile kind is rejected", async () => {
  await assert.rejects(() => runHostEdit(`await host.run("pwd", { kind: "plan9" }); return 1;`), HostEditError);
});

test("normalizeSpawnProfile aliases kind and accepts nested profile", () => {
  assert.equal(normalizeSpawnProfile({ kind: "pwsh" }).kind, "windows");
  assert.equal(normalizeSpawnProfile({ kind: "linux" }).kind, "wsl");
  assert.equal(normalizeSpawnProfile({ profile: { kind: "bash" } }).kind, "wsl");
  assert.equal(normalizeSpawnProfile({}).kind, HOST_KIND);
});
