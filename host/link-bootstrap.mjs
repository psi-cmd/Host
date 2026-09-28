import fs from "node:fs";
import { psSingleQuote, shSingleQuote } from "./shell-quote.mjs";

function normalizeWebSocketUrl(value) {
  const url = new URL(String(value));
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`HostLink URL must use http(s) or ws(s), got ${url.protocol}`);
  }
  return url;
}

// The connect scripts live as real files under link-scripts/ so they can be
// read, linted and diffed as sh/PowerShell/Python. Templates carry
// @@TOKEN@@ placeholders that are filled with already-quoted values.
const SCRIPT_DIR = new URL("./link-scripts/", import.meta.url);

function readScript(name) {
  return fs.readFileSync(new URL(name, SCRIPT_DIR), "utf8");
}

const PYTHON_WEBSOCKET_BRIDGE = readScript("websocket-bridge.py");
const SHELL_CONNECT_TEMPLATE = readScript("connect.sh.tmpl");
const POWERSHELL_CONNECT_TEMPLATE = readScript("connect.ps1.tmpl");

function fillTemplate(template, values) {
  return template.replace(/@@([A-Z_]+)@@/g, (_match, key) => {
    if (!Object.hasOwn(values, key)) throw new Error(`HostLink script template has no value for ${key}`);
    return values[key];
  });
}

function renderNativeHelperCases(nativeHelpers = []) {
  const rows = [];
  for (const helper of nativeHelpers) {
    const target = String(helper?.target || "");
    const url = String(helper?.url || "");
    const sha256 = String(helper?.sha256 || "").toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(target) || !/^https?:\/\//.test(url) || !/^[a-f0-9]{64}$/.test(sha256)) continue;
    rows.push(`    ${target}) NATIVE_URL=${shSingleQuote(url)}; NATIVE_SHA256=${shSingleQuote(sha256)} ;;`);
  }
  return rows.join("\n");
}

export function renderHostLinkShellScript({ url, nativeHelpers = [] }) {
  const target = normalizeWebSocketUrl(url);
  return fillTemplate(SHELL_CONNECT_TEMPLATE, {
    HOSTLINK_URL: shSingleQuote(target.href),
    PYTHON_BRIDGE: PYTHON_WEBSOCKET_BRIDGE,
    NATIVE_CASES: renderNativeHelperCases(nativeHelpers) || "    *) ;;",
  });
}

export function renderHostLinkPowerShellScript({ url }) {
  const target = normalizeWebSocketUrl(url);
  return fillTemplate(POWERSHELL_CONNECT_TEMPLATE, { HOSTLINK_URL: psSingleQuote(target.href) });
}

export function renderHostLinkCmdScript({ powershellUrl }) {
  const escaped = String(powershellUrl).replaceAll("%", "%%");
  return `@echo off\r\nif "%~1"=="" (\r\n  echo usage: connect.cmd ^<profile-name^> 1>&2\r\n  exit /b 2\r\n)\r\nset "HOSTLINK_PS1=%TEMP%\\host-link-connect-%RANDOM%.ps1"\r\npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -UseBasicParsing '${escaped}' -OutFile $env:HOSTLINK_PS1" || exit /b 1\r\npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%HOSTLINK_PS1%" "%~1"\r\nset "HOSTLINK_STATUS=%ERRORLEVEL%"\r\ndel /q "%HOSTLINK_PS1%" >nul 2>nul\r\nexit /b %HOSTLINK_STATUS%\r\n`;
}
