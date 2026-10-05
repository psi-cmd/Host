import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  createHostLinkProfileAdapter,
  frameHostLinkCommand,
  normalizeHostLinkShell,
} from "./link-profile.mjs";

test("HostLink accepts cmd as a Windows shell", () => {
  assert.equal(normalizeHostLinkShell("cmd"), "cmd");
  assert.equal(normalizeHostLinkShell("cmd.exe"), "cmd");
});

test("cmd command framing preserves the command exit code", { skip: process.platform !== "win32" }, () => {
  const marker = "__HOST_LINK_CMD_TEST__";
  const frame = frameHostLinkCommand("cmd", "cmd.exe /D /C exit /B 7", marker);
  const result = spawnSync("cmd.exe", ["/D", "/Q"], {
    input: `${frame}\r\n`,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, new RegExp(`${marker}:7`));
});

test("cmd profile wraps cwd without losing the command status", () => {
  const adapter = createHostLinkProfileAdapter({
    name: "cmd-test",
    shell: "cmd",
    port: 8792,
  });
  const shot = adapter.oneShot("cmd.exe /D /C exit /B 9", { cwd: "C:/work" });
  assert.match(shot.stdin, /pushd "C:\/work"/);
  assert.match(shot.stdin, /set "__host_link_cwd_status=%errorlevel%"/);
  assert.match(shot.stdin, /cmd\.exe \/D \/C exit \/B %__host_link_cwd_status%$/);
  assert.equal(adapter.console.init("C:/work"), 'cd /D "C:/work"\r\ncd');
});
