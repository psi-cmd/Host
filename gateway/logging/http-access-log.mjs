import path from "node:path";
import { promises as fsp } from "node:fs";
import { MCP_HTTP_LOG_CONSOLE, MCP_HTTP_LOG_ENABLED, MCP_HTTP_LOG_FILE } from "../../config.mjs";
import { scopesFromOAuthQuery } from "../oauth/discovery.mjs";

const SKIP_LOG_PATHS = new Set(["/", "/healthz"]);

function headerValue(headers, name) {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(",");
  return typeof value === "string" ? value : "";
}

function jsonRpcMethods(body) {
  const messages = Array.isArray(body) ? body : body ? [body] : [];
  return messages.map((message) => message?.method).filter((method) => typeof method === "string");
}

function firstQueryValue(value) {
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : "";
  return typeof value === "string" ? value : "";
}

export function summarizeHttpAccess(req, res, { ms = 0 } = {}) {
  const headers = req.headers || {};
  const wwwAuthenticate = String(res.getHeader?.("www-authenticate") || "");
  const scopes = scopesFromOAuthQuery(req.query);
  return {
    method: req.method || "",
    path: req.path || req.url || "",
    url: req.originalUrl || req.url || "",
    scopes,
    resource: firstQueryValue(req.query?.resource),
    rpc: jsonRpcMethods(req.body),
    auth: Boolean(headerValue(headers, "authorization")),
    ua: headerValue(headers, "user-agent"),
    origin: headerValue(headers, "origin"),
    referer: headerValue(headers, "referer"),
    accept: headerValue(headers, "accept"),
    forwardedFor: headerValue(headers, "x-forwarded-for"),
    cfConnectingIp: headerValue(headers, "cf-connecting-ip"),
    cfRay: headerValue(headers, "cf-ray"),
    mcpProtocol: headerValue(headers, "mcp-protocol-version"),
    // The client after MCP_TRUST_PROXY, and the address that connected.
    ip: req.ip || req.socket?.remoteAddress || "",
    peer: req.socket?.remoteAddress || "",
    status: res.statusCode || 0,
    wwwAuthenticate,
    ms,
  };
}

export function formatHttpAccessLine(entry) {
  const rpc = entry.rpc.length ? entry.rpc.join(",") : "-";
  const scopes = entry.scopes.length ? entry.scopes.join(",") : "-";
  const ua = entry.ua ? entry.ua.slice(0, 120) : "-";
  const www = entry.wwwAuthenticate ? entry.wwwAuthenticate.slice(0, 240) : "-";
  return `mcp-http ${entry.status} ${entry.method} ${entry.url} rpc=${rpc} scopes=${scopes} auth=${entry.auth ? "yes" : "no"} ua=${JSON.stringify(ua)} www=${JSON.stringify(www)} ${entry.ms}ms`;
}

function shouldSkip(req) {
  if (req.method !== "GET") return false;
  const pathName = req.path || "";
  return SKIP_LOG_PATHS.has(pathName);
}

function writeHttpAccessLog(entry) {
  if (MCP_HTTP_LOG_CONSOLE) {
    console.log(formatHttpAccessLine(entry));
  }

  const line = `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event: "http", ...entry })}\n`;
  void fsp
    .mkdir(path.dirname(MCP_HTTP_LOG_FILE), { recursive: true })
    .then(() => fsp.appendFile(MCP_HTTP_LOG_FILE, line, "utf8"))
    .catch((error) => {
      console.error(`Failed to write HTTP access log ${MCP_HTTP_LOG_FILE}:`, error);
    });
}

export function httpAccessLog(req, res, next) {
  if (!MCP_HTTP_LOG_ENABLED) {
    next();
    return;
  }

  const started = Date.now();
  let logged = false;
  const logOnce = () => {
    if (logged || shouldSkip(req)) return;
    logged = true;
    writeHttpAccessLog(summarizeHttpAccess(req, res, { ms: Date.now() - started }));
  };

  res.on("finish", logOnce);
  res.on("close", logOnce);
  next();
}

export { MCP_HTTP_LOG_FILE };
