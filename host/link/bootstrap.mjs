import fs from "node:fs";
import { psSingleQuote, shSingleQuote } from "../shell-quote.mjs";

function normalizeWebSocketUrl(value) {
  const url = new URL(String(value));
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`HostLink URL must use http(s) or ws(s), got ${url.protocol}`);
  }
  return url;
}

// Read templates on demand so bootstrap/script changes become visible without
// restarting the Host sidecar.
const SCRIPT_DIR = new URL("./scripts/", import.meta.url);

function readScript(name) {
  return fs.readFileSync(new URL(name, SCRIPT_DIR), "utf8");
}

function fillTemplate(template, values) {
  return template.replace(/@@([A-Z0-9_]+)@@/g, (_match, key) => {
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

export function renderHostLinkShellScript({ url, nativeHelpers = [], askPassword = false }) {
  const target = normalizeWebSocketUrl(url);
  return fillTemplate(readScript("connect.sh.tmpl"), {
    HOSTLINK_URL: shSingleQuote(target.href),
    PYTHON_BRIDGE: readScript("websocket-bridge.py"),
    NATIVE_CASES: renderNativeHelperCases(nativeHelpers) || "    *) ;;",
    ASK_PASSWORD: askPassword ? "1" : "0",
  });
}

export function renderHostLinkPowerShellScript({ url, askPassword = false }) {
  const target = normalizeWebSocketUrl(url);
  return fillTemplate(readScript("connect.ps1.tmpl"), { HOSTLINK_URL: psSingleQuote(target.href), ASK_PASSWORD: askPassword ? "$true" : "$false" });
}

function cmdLiteral(value) {
  return String(value ?? "").replaceAll("%", "%%");
}

export function renderHostLinkCmdScript({ url, nativeHelpers = [], askPassword = false }) {
  const target = normalizeWebSocketUrl(url);
  const helper = nativeHelpers.find((row) => row?.target === "windows-x86_64") || null;
  return fillTemplate(readScript("connect.cmd.tmpl"), {
    HOSTLINK_URL: cmdLiteral(target.href),
    NATIVE_URL: cmdLiteral(helper?.url || ""),
    NATIVE_SHA256: cmdLiteral(String(helper?.sha256 || "").toLowerCase()),
    ASK_PASSWORD: askPassword ? "1" : "0",
  });
}
