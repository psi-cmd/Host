import { encodePowerShellCommand, psSingleQuote, shSingleQuote } from "../shell-quote.mjs";

// How a command reaches each console language: `wrap` prefixes a one-shot
// command with its cwd, `init` sets a console's starting directory, `frame`
// wraps one console command so its end and exit status can be recognized, and
// `end` matches that end marker. Exposed to agents as host.profiles.protocols.

export function wrapBashCommandWithCwd(command, cwd) {
  const cwdText = String(cwd ?? "").trim();
  if (!cwdText) return command;
  return `cd ${shSingleQuote(cwdText)} && ${command}`;
}

export function wrapPowerShellCommandWithCwd(command, cwd) {
  const cwdText = String(cwd ?? "").trim();
  if (!cwdText) return command;
  return `Set-Location -LiteralPath ${psSingleQuote(cwdText)}; ${command}`;
}

export function buildBashInitCwdCommand(cwd = "") {
  const cwdText = String(cwd ?? "").trim();
  return cwdText ? `cd ${shSingleQuote(cwdText)} && pwd` : "cd ~ && pwd";
}

export function buildPowerShellInitCwdCommand(cwd = "") {
  const cwdText = String(cwd ?? "").trim();
  if (cwdText) {
    return `Set-Location -LiteralPath ${psSingleQuote(cwdText)}; (Get-Location).Path`;
  }
  return "Set-Location $HOME; (Get-Location).Path";
}

export function buildPowerShellStdinOneShotCommand() {
  return [
    "$source = [Console]::In.ReadToEnd()",
    "$status = 0",
    "try {",
    "  Remove-Variable LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue",
    "  & ([ScriptBlock]::Create($source))",
    "  $scriptSucceeded = $?",
    "  if (Test-Path variable:global:LASTEXITCODE) { $status = [int]$global:LASTEXITCODE }",
    "  elseif (-not $scriptSucceeded) { $status = 1 }",
    "} catch {",
    "  [Console]::Error.WriteLine($_)",
    "  $status = 1",
    "}",
    "exit $status",
  ].join("\n");
}

export function buildWindowsPowerShellHostCommand() {
  return [
    "$ErrorActionPreference = 'Continue'",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "while ($true) {",
    "  $line = [Console]::In.ReadLine()",
    "  if ($null -eq $line) { break }",
    "  if (-not $line.StartsWith('MCPB64:')) { continue }",
    "  $payload = $line.Substring(7)",
    "  $sep = $payload.IndexOf([char]0x1e)",
    "  if ($sep -lt 1) { continue }",
    "  $marker = $payload.Substring(0, $sep)",
    "  $command = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload.Substring($sep + 1)))",
    "  $status = 0",
    "  try {",
    "    Remove-Variable LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue",
    "    Invoke-Expression -Command $command | ForEach-Object { [Console]::Out.WriteLine([string]$_) }",
    "    if (Test-Path variable:global:LASTEXITCODE) { $status = [int]$global:LASTEXITCODE }",
    "    elseif (-not $?) { $status = 1 }",
    "  } catch {",
    "    [Console]::Error.WriteLine($_)",
    "    $status = 1",
    "  }",
    "  [Console]::Out.Write([string]::Format([char]10 + '{0}:{1}' + [char]10, $marker, $status))",
    "}",
  ].join("\n");
}

export function buildBashRunScript(command, marker) {
  return [
    `__mcp_command=${shSingleQuote(command)}`,
    'eval "$__mcp_command"',
    "__mcp_status=$?",
    `printf '\\n${marker}:%s\\n' "$__mcp_status"`,
    "unset __mcp_command __mcp_status",
  ].join("\n");
}

export function buildPowerShellRunScript(command, marker) {
  const b64 = Buffer.from(String(command), "utf8").toString("base64");
  return `MCPB64:${marker}\u001e${b64}`;
}

export function defaultEndRegex(marker) {
  return new RegExp(`\\n?${marker}:(\\d+)\\r?\\n?`);
}

function jsonStringLiteral(value) {
  return JSON.stringify(String(value));
}

function wrapNodeCommandWithCwd(command, cwd) {
  const cwdText = String(cwd ?? "").trim();
  if (!cwdText) return String(command);
  return `process.chdir(${jsonStringLiteral(cwdText)});\n${String(command)}`;
}

function buildNodeInitCwdCommand(cwd = "") {
  const cwdText = String(cwd ?? "").trim();
  return cwdText ? `process.chdir(${jsonStringLiteral(cwdText)})` : null;
}

function buildNodeRunScript(command, marker) {
  const payload = Buffer.from(String(command), "utf8").toString("base64");
  const markerText = jsonStringLiteral(String(marker));
  return [
    "(() => {",
    "let __hostStatus = 0;",
    "try {",
    `const __hostValue = (0, eval)(Buffer.from(${jsonStringLiteral(payload)}, "base64").toString("utf8"));`,
    "if (__hostValue !== undefined) console.log(__hostValue);",
    "} catch (__hostError) {",
    "console.error(__hostError);",
    "__hostStatus = 1;",
    "}",
    `console.log(${markerText} + ":" + __hostStatus);`,
    "})()",
  ].join(" ");
}

function wrapPythonCommandWithCwd(command, cwd) {
  const cwdText = String(cwd ?? "").trim();
  if (!cwdText) return String(command);
  return `import os\nos.chdir(${jsonStringLiteral(cwdText)})\n${String(command)}`;
}

function buildPythonInitCwdCommand(cwd = "") {
  const cwdText = String(cwd ?? "").trim();
  return cwdText ? `import os; os.chdir(${jsonStringLiteral(cwdText)})` : null;
}

function buildPythonRunScript(command, marker) {
  const commandB64 = Buffer.from(String(command), "utf8").toString("base64");
  const wrapper = [
    "import base64, traceback",
    "def __host_exec():",
    "    __host_status = 0",
    `    __host_source = base64.b64decode(${jsonStringLiteral(commandB64)}).decode("utf-8")`,
    "    try:",
    "        try:",
    "            __host_code = compile(__host_source, '<host>', 'single')",
    "        except SyntaxError:",
    "            __host_code = compile(__host_source, '<host>', 'exec')",
    "        exec(__host_code, globals(), globals())",
    "    except BaseException:",
    "        traceback.print_exc()",
    "        __host_status = 1",
    `    print(${jsonStringLiteral(String(marker))} + ':' + str(__host_status))`,
    "__host_exec()",
    "del __host_exec",
  ].join("\n");
  const wrapperB64 = Buffer.from(wrapper, "utf8").toString("base64");
  return `exec(compile(__import__("base64").b64decode(${jsonStringLiteral(wrapperB64)}), "<host-frame>", "exec"))`;
}

export const PROFILE_PROTOCOLS = Object.freeze({
  bash: Object.freeze({
    quote: shSingleQuote,
    wrap: wrapBashCommandWithCwd,
    init: buildBashInitCwdCommand,
    frame: buildBashRunScript,
    end: defaultEndRegex,
  }),
  pwsh: Object.freeze({
    quote: psSingleQuote,
    wrap: wrapPowerShellCommandWithCwd,
    init: buildPowerShellInitCwdCommand,
    frame: buildPowerShellRunScript,
    end: defaultEndRegex,
    encodeCommand: encodePowerShellCommand,
    hostCommand: buildWindowsPowerShellHostCommand(),
    hostCommandEncoded: encodePowerShellCommand(buildWindowsPowerShellHostCommand()),
  }),
  node: Object.freeze({
    quote: jsonStringLiteral,
    wrap: wrapNodeCommandWithCwd,
    init: buildNodeInitCwdCommand,
    frame: buildNodeRunScript,
    end: defaultEndRegex,
  }),
  python: Object.freeze({
    quote: jsonStringLiteral,
    wrap: wrapPythonCommandWithCwd,
    init: buildPythonInitCwdCommand,
    frame: buildPythonRunScript,
    end: defaultEndRegex,
  }),
});
