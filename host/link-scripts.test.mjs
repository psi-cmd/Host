import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { renderHostLinkPowerShellScript, renderHostLinkShellScript } from "./link-bootstrap.mjs";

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
  const shell = renderHostLinkShellScript({ url: URL_TEXT });
  const ps = renderHostLinkPowerShellScript({ url: URL_TEXT });
  for (const script of [shell, ps]) assert.doesNotMatch(script, /@@[A-Z_]+@@/);
  assert.match(shell, /\*\) ;;/);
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
