import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { operatorPath } from "../../shared/operator-root.mjs";

const DEFAULT_FILE = operatorPath("secrets.env");
const DEFAULT_CDP = "http://127.0.0.1:9222";

function alive(cookie, nowSeconds) {
  const expires = Number(cookie?.expires ?? -1);
  return expires <= 0 || expires > nowSeconds;
}

function domainMatches(hostname, rawDomain) {
  const host = String(hostname || "").toLowerCase();
  const raw = String(rawDomain || "").toLowerCase();
  const domain = raw.replace(/^\./, "");
  if (!host || !domain) return false;
  return raw.startsWith(".") ? host === domain || host.endsWith("." + domain) : host === domain;
}

function pathMatches(requestPath, cookiePath) {
  const request = requestPath || "/";
  const cookie = cookiePath || "/";
  if (request === cookie) return true;
  if (!request.startsWith(cookie)) return false;
  return cookie.endsWith("/") || request[cookie.length] === "/";
}

export function cookiesForUrl(cookies, value, nowSeconds = Date.now() / 1000) {
  const url = new URL(value);
  return [...(cookies || [])]
    .filter((cookie) => domainMatches(url.hostname, cookie.domain))
    .filter((cookie) => pathMatches(url.pathname || "/", cookie.path || "/"))
    .filter((cookie) => !cookie.secure || url.protocol === "https:")
    .filter((cookie) => alive(cookie, nowSeconds))
    .sort((a, b) => String(b.path || "/").length - String(a.path || "/").length);
}

export function cookieHeaderForUrl(cookies, value, nowSeconds = Date.now() / 1000) {
  return cookiesForUrl(cookies, value, nowSeconds)
    .map((cookie) => cookie.name + "=" + cookie.value)
    .join("; ");
}

function cookieValue(cookies, name, host = "") {
  const matches = (cookies || [])
    .filter((cookie) => cookie.name === name)
    .filter((cookie) => !host || domainMatches(host, cookie.domain))
    .sort((a, b) => String(b.domain || "").length - String(a.domain || "").length || String(b.path || "").length - String(a.path || "").length);
  return matches[0]?.value || "";
}

export function extractBrowserSecrets(cookies, { includeYoutube = true, includeBilibili = true } = {}) {
  const updates = {};
  const found = {};

  const youtube = cookiesForUrl(cookies, "https://www.youtube.com/youtubei/v1/player");
  const youtubeNames = new Set(youtube.map((cookie) => cookie.name));
  const youtubeLoggedIn = youtubeNames.has("SAPISID") || youtubeNames.has("__Secure-1PSID");
  found.youtube = youtubeLoggedIn;
  if (includeYoutube && youtubeLoggedIn) {
    updates.YOUTUBE_COOKIE = youtube.map((cookie) => cookie.name + "=" + cookie.value).join("; ");
  }

  const biliSess = cookieValue(cookies, "SESSDATA", "api.bilibili.com");
  const biliJct = cookieValue(cookies, "bili_jct", "api.bilibili.com");
  found.bilibili = !!biliSess;
  if (includeBilibili && biliSess) {
    updates.BILIBILI_COOKIE = cookieHeaderForUrl(cookies, "https://api.bilibili.com/x/web-interface/nav");
    updates.BILIBILI_SESSDATA = biliSess;
    if (biliJct) updates.BILIBILI_BILI_JCT = biliJct;
  }

  return { updates, found };
}

function envLine(key, value) {
  const text = String(value ?? "");
  if (/\r|\n/.test(text)) throw new Error("Secret " + key + " contains a newline and cannot be written to env format.");
  const escaped = text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");
  return key + '="' + escaped + '"';
}

export function upsertEnvText(text, updates) {
  const source = String(text ?? "");
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source ? source.split(/\r?\n/) : [];
  const pending = new Map(Object.entries(updates || {}).filter(([, value]) => value != null && String(value) !== ""));
  const out = lines.map((line) => {
    const match = /^(\s*)(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (!match || !pending.has(match[2])) return line;
    const value = pending.get(match[2]);
    pending.delete(match[2]);
    return match[1] + envLine(match[2], value);
  });
  if (pending.size) {
    if (out.length && out[out.length - 1] !== "") out.push("");
    for (const [key, value] of pending) out.push(envLine(key, value));
  }
  return out.join(newline).replace(new RegExp(newline + "+$"), "") + newline;
}

function parseArgs(argv) {
  const opts = { cdp: DEFAULT_CDP, file: DEFAULT_FILE, dryRun: false, includeYoutubeLive: false, youtubeFrozen: false };
  for (const arg of argv) {
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--include-youtube-live") opts.includeYoutubeLive = true;
    else if (arg === "--youtube-frozen") opts.youtubeFrozen = true;
    else if (arg.startsWith("--cdp=")) opts.cdp = arg.slice(6);
    else if (arg.startsWith("--file=")) opts.file = path.resolve(arg.slice(7));
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error("Unknown argument: " + arg);
  }
  return opts;
}

async function openBrowserCdp(baseUrl) {
  const base = String(baseUrl || DEFAULT_CDP).replace(/\/$/, "");
  let versionResponse;
  try {
    versionResponse = await fetch(base + "/json/version", { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    throw new Error(`No Chrome is listening for DevTools at ${base}. Start Chrome with --remote-debugging-port and its own --user-data-dir, sign in there, then rerun (see docs/agent-setup/cdp.md).`, { cause: error });
  }
  if (!versionResponse.ok) throw new Error("Chrome CDP /json/version returned HTTP " + versionResponse.status);
  const version = await versionResponse.json();
  const wsUrl = version.webSocketDebuggerUrl;
  if (!wsUrl) throw new Error("Chrome CDP did not expose webSocketDebuggerUrl.");
  if (typeof WebSocket !== "function") throw new Error("This Node runtime does not provide WebSocket.");

  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let nextId = 1;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out connecting to Chrome CDP.")), 5000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Could not connect to Chrome CDP WebSocket.")); }, { once: true });
  });
  ws.addEventListener("message", (event) => {
    let message;
    try { message = JSON.parse(String(event.data)); } catch { return; }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message || "CDP error"));
    else waiter.resolve(message.result || {});
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Timed out calling CDP " + method));
    }, 10000);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { call, close: () => ws.close() };
}

async function browserCookiesFromCdp(baseUrl) {
  const cdp = await openBrowserCdp(baseUrl);
  try {
    const result = await cdp.call("Storage.getCookies");
    return result.cookies || [];
  } finally {
    cdp.close();
  }
}

export async function exportBrowserSecrets({ cdp = DEFAULT_CDP, file = DEFAULT_FILE, dryRun = false, includeYoutubeLive = false } = {}) {
  const cookies = await browserCookiesFromCdp(cdp);
  const { updates, found } = extractBrowserSecrets(cookies, { includeYoutube: includeYoutubeLive, includeBilibili: true });
  const keys = Object.keys(updates);
  if (!dryRun && keys.length) {
    const previous = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    fs.writeFileSync(file, upsertEnvText(previous, updates), { mode: 0o600 });
  }
  return { file, dryRun, cookieCount: cookies.length, updatedKeys: keys, found, includeYoutubeLive };
}

export async function exportFrozenYoutubeSecrets({ cdp = DEFAULT_CDP, file = DEFAULT_FILE, dryRun = false, prompt = true } = {}) {
  const client = await openBrowserCdp(cdp);
  let browserContextId = "";
  let rl = null;
  try {
    ({ browserContextId } = await client.call("Target.createBrowserContext", { disposeOnDetach: false }));
    if (!browserContextId) throw new Error("Chrome did not create an off-the-record browser context.");
    await client.call("Target.createTarget", {
      url: "https://www.youtube.com/",
      browserContextId,
      newWindow: true,
      background: false,
    });
    if (prompt) {
      console.log("Opened a dedicated temporary YouTube credential window.");
      console.log("Log in to YouTube in that window. Do not use this window for normal browsing.");
      rl = createInterface({ input, output });
      await rl.question("After YouTube shows you as signed in, press Enter here to freeze/export this session: ");
    }
    const result = await client.call("Storage.getCookies", { browserContextId });
    const cookies = result.cookies || [];
    const { updates, found } = extractBrowserSecrets(cookies, { includeYoutube: true, includeBilibili: false });
    if (!found.youtube || !updates.YOUTUBE_COOKIE) {
      throw new Error("The dedicated YouTube window is not logged in; no YOUTUBE_COOKIE was exported.");
    }
    if (!dryRun) {
      const previous = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      fs.writeFileSync(file, upsertEnvText(previous, { YOUTUBE_COOKIE: updates.YOUTUBE_COOKIE }), { mode: 0o600 });
    }
    return { file, dryRun, cookieCount: cookies.length, updatedKeys: ["YOUTUBE_COOKIE"], found };
  } finally {
    if (rl) rl.close();
    if (browserContextId) {
      try { await client.call("Target.disposeBrowserContext", { browserContextId }); } catch {}
    }
    client.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("Usage: node scripts/deploy/export-browser-secrets.mjs [--dry-run] [--cdp=http://127.0.0.1:9222] [--file=secrets.env] [--include-youtube-live | --youtube-frozen]");
    return;
  }
  const result = opts.youtubeFrozen ? await exportFrozenYoutubeSecrets(opts) : await exportBrowserSecrets(opts);
  console.log("Chrome cookies read:", result.cookieCount);
  if (opts.youtubeFrozen) {
    console.log("YouTube frozen login:", result.found.youtube ? "found" : "not found");
  } else if (opts.includeYoutubeLive) {
    console.log("YouTube live login:", result.found.youtube ? "found (exported; may rotate while Chrome stays open)" : "not found (existing secret kept)");
  } else {
    console.log("YouTube live login:", result.found.youtube ? "found (not exported; use npm run secrets:youtube for a stable frozen session)" : "not found");
  }
  if (!opts.youtubeFrozen) console.log("Bilibili login:", result.found.bilibili ? "found" : "not found (existing secret kept)");
  console.log(result.dryRun ? "Would update:" : "Updated:", result.updatedKeys.length ? result.updatedKeys.join(", ") : "none");
  if (!result.dryRun && result.updatedKeys.length) console.log("Secrets file:", result.file);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("Secret export failed:", error?.message || error);
    process.exitCode = 1;
  });
}
