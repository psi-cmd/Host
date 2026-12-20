import "../testing/host-link-test-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  renderHostLinkCmdScript,
  renderHostLinkPowerShellScript,
  renderHostLinkShellScript,
} from "./bootstrap.mjs";

const URL_TEXT = "https://h.example/host-link/connect";

function check(t, command, args, input) {
  const result = spawnSync(command, args, { input, encoding: "utf8" });
  if (result.error?.code === "ENOENT") {
    t.skip(`${command} is not installed`);
    return;
  }
  assert.equal(result.status, 0, `${command} rejected the script:\n${result.stderr || result.stdout}`);
}

test("rendered templates have every placeholder filled", () => {
  const nativeHelpers = [{
    target: "windows-x86_64",
    url: "https://h.example/host-link/bin/windows-x86_64",
    sha256: "a".repeat(64),
  }];
  const shell = renderHostLinkShellScript({ url: URL_TEXT });
  const ps = renderHostLinkPowerShellScript({ url: URL_TEXT });
  const cmd = renderHostLinkCmdScript({ url: URL_TEXT, nativeHelpers });
  for (const script of [shell, ps, cmd]) assert.doesNotMatch(script, /@@[A-Z_]+@@/);
  assert.match(shell, /\*\) ;;/);
  assert.doesNotMatch(cmd, /powershell/i);
  assert.match(cmd, /windows-x86_64/);
  assert.match(cmd, new RegExp(`HOSTLINK_NATIVE_SHA256=${"a".repeat(64)}`));
});

test("the POSIX connect script parses with sh -n", (t) => {
  check(t, "sh", ["-n"], renderHostLinkShellScript({ url: URL_TEXT }));
});

test("the embedded Python bridge compiles", (t) => {
  const shell = renderHostLinkShellScript({ url: URL_TEXT });
  const start = shell.indexOf("import base64");
  const end = shell.indexOf("\nHOSTLINK_PY", start);
  assert.ok(start >= 0 && end > start, "python bridge heredoc not found");
  const python = process.platform === "win32" ? "python" : "python3";
  check(t, python, ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], shell.slice(start, end));
});

test("the PowerShell connect script parses", (t) => {
  const parse = "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }";
  check(t, "pwsh", ["-NoLogo", "-NoProfile", "-Command", parse], renderHostLinkPowerShellScript({ url: URL_TEXT }));
});
