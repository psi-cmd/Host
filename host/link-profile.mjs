import { fileURLToPath } from "node:url";

const LINK_PROXY = fileURLToPath(new URL("./link-proxy.mjs", import.meta.url));

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function defaultEnd(marker) {
  return new RegExp(`\\n?${marker}:(\\d+)\\r?\\n?`);
}

function shFrame(command, marker) {
  return [
    `__host_link_command=${shQuote(command)}`,
    'eval "$__host_link_command"',
    "__host_link_status=$?",
    `printf '\\n${marker}:%s\\n' "$__host_link_status"`,
    "unset __host_link_command __host_link_status",
  ].join("\n");
}

function pwshFrame(command, marker) {
  const b64 = Buffer.from(String(command), "utf8").toString("base64");
  const markerText = psQuote(marker);
  return `$__hostLinkCommand = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); ` +
    `$__hostLinkStatus = 0; ` +
    `try { Remove-Variable LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue; ` +
    `Invoke-Expression -Command $__hostLinkCommand; ` +
    `if (Test-Path variable:global:LASTEXITCODE) { $__hostLinkStatus = [int]$global:LASTEXITCODE } ` +
    `elseif (-not $?) { $__hostLinkStatus = 1 } ` +
    `} catch { Write-Error $_; $__hostLinkStatus = 1 }; ` +
    `Write-Output (${markerText} + ':' + $__hostLinkStatus); ` +
    `Remove-Variable __hostLinkCommand,__hostLinkStatus -ErrorAction SilentlyContinue`;
}

function wrapOneShot(shell, command, cwd) {
  const text = String(cwd ?? "").trim();
  if (shell === "pwsh") {
    if (!text) return `& { ${command} }`;
    return `& { Push-Location -LiteralPath ${psQuote(text)}; try { ${command} } finally { Pop-Location } }`;
  }
  if (!text) return `(${command})`;
  return `(cd ${shQuote(text)} && ${command})`;
}

function initForCwd(shell, cwd) {
  const text = String(cwd ?? "").trim();
  if (shell === "pwsh") {
    return text ? `Set-Location -LiteralPath ${psQuote(text)}; (Get-Location).Path` : "Set-Location $HOME; (Get-Location).Path";
  }
  return text ? `cd ${shQuote(text)} && pwd` : "cd ~ && pwd";
}

export function normalizeHostLinkShell(shell) {
  const value = String(shell ?? "").trim().toLowerCase();
  if (value === "sh" || value === "bash") return "sh";
  if (value === "pwsh" || value === "powershell") return "pwsh";
  throw new Error(`unsupported HostLink shell ${JSON.stringify(shell)}; expected sh or pwsh`);
}

export function frameHostLinkCommand(shell, command, marker) {
  const normalized = normalizeHostLinkShell(shell);
  return normalized === "pwsh" ? pwshFrame(command, marker) : shFrame(command, marker);
}

export function createHostLinkProfileAdapter({ name, shell, host = "127.0.0.1", port }) {
  const profile = String(name ?? "").trim().toLowerCase();
  const normalizedShell = normalizeHostLinkShell(shell);
  const targetPort = Number(port);
  if (!profile) throw new Error("HostLink profile name is required");
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) throw new Error("HostLink port is invalid");

  const commonArgs = [LINK_PROXY, "--host", String(host), "--port", String(targetPort), "--profile", profile, "--shell", normalizedShell];
  return {
    description: `connected HostLink ${normalizedShell} profile`,
    oneShot(command, context) {
      return {
        exe: process.execPath,
        args: [...commonArgs, "--mode", "run"],
        stdin: wrapOneShot(normalizedShell, command, context?.cwd),
      };
    },
    console: {
      spawn() {
        return { exe: process.execPath, args: [...commonArgs, "--mode", "console"] };
      },
      init(cwd) {
        return initForCwd(normalizedShell, cwd);
      },
      frame(command, marker) {
        return frameHostLinkCommand(normalizedShell, command, marker);
      },
      end(marker) {
        return defaultEnd(marker);
      },
    },
  };
}
