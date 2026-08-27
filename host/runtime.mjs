import crypto from "node:crypto";
import { spawn } from "node:child_process";
import vm from "node:vm";
import {
  WSL_COMMAND_TIMEOUT_MS,
  WSL_MAX_COMMAND_TIMEOUT_MS,
  WSL_MAX_OUTPUT_CHARS,
} from "../config.mjs";
import { listHostEnvironments, requireProfileLine, resolveHostEnvironment, wslEnvironmentOn } from "./environments.mjs";
import {
  closeAllHostBrowserSessions,
  closeHostBrowserSession,
  isHostBrowserSession,
  launchHostBrowser,
} from "./browser.mjs";
import { turnstileApplyGate } from "./turnstile.mjs";
import {
  attachHostCdp,
  closeAllHostCdpSessions,
  closeHostCdpSession,
  isHostCdpHandle,
  listHostCdpTargets,
  openHostCdpPage,
} from "./cdp.mjs";
import {
  attachHostFrida,
  closeAllHostFridaSessions,
  closeHostFridaSession,
  isHostFridaHandle,
  listHostFridaProcesses,
} from "./frida.mjs";
import { closeHostGuiWorker, createHostGuiApi } from "./gui.mjs";
import { createHostDesktopApi } from "./desktop.mjs";
import { createHostMcpApi } from "./ns-mcp.mjs";
import { createHostFsApi, cwdForProfile } from "./fs.mjs";
import { decodeObservedAudio, decodeObservedImage, freezeJsonValue, mcpContentFromHostEdit } from "./observe.mjs";
import { transformBangCells } from "./bang.mjs";
import { seekText } from "./seek.mjs";
import {
  listElevatedCapabilities,
  loadElevatedCapability,
  readElevatedDoc,
  readElevatedSource,
  registerElevatedCapability,
  removeElevatedCapability,
} from "./elevated.mjs";

export const HOST_DISTRO = process.platform === "win32" ? "Windows" : process.env.WSL_DISTRO_NAME || "WSL";
export const HOST_PROFILE = process.platform === "win32" ? "windows-bash" : wslEnvironmentOn(HOST_DISTRO);
export const HOST_USER = process.platform === "win32" ? process.env.USERNAME || process.env.USER || "Windows" : process.env.USER || "WSL";
export const DEFAULT_EDIT_TIMEOUT_MS = 25_000;
export const MAX_EDIT_TIMEOUT_MS = 30_000;
export const MAX_EDIT_CHARS = 100_000;
export const MAX_PEER_MESSAGE_CHARS = 100_000;

const FLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const sessions = new Map();
const namespaces = new Map();
const pendingMessages = new Map();
const consoleHandles = new WeakSet();

export class HostEditError extends Error {
  constructor(message, sessionId = "") {
    super(message);
    this.name = "HostEditError";
    this.sessionId = sessionId || "";
  }
}

export function normalizeFlowId(id) {
  if (id == null) return "";
  const text = String(id).trim();
  if (!text) return "";
  if (!FLOW_ID_RE.test(text)) {
    throw new HostEditError(
      `host id must be 1-64 letters, digits, dot, underscore, or hyphen; got ${JSON.stringify(text)}`,
    );
  }
  return text;
}

export function allocateFlowId() {
  return `h${crypto.randomBytes(4).toString("hex")}`;
}

function allocateInternalSessionId() {
  return `s${crypto.randomBytes(4).toString("hex")}`;
}

function normalizePeerMessage(message, sessionId = "") {
  const text = String(message ?? "");
  if (!text.trim()) throw new HostEditError("host.message requires a non-empty message.", sessionId);
  if (text.length > MAX_PEER_MESSAGE_CHARS) {
    throw new HostEditError(`host.message exceeds ${MAX_PEER_MESSAGE_CHARS} characters.`, sessionId);
  }
  return text;
}

function queueHostMessage(fromFlowId, targetId, message) {
  const targetFlowId = normalizeFlowId(targetId);
  if (!targetFlowId) throw new HostEditError("host.message requires a target flow id.", fromFlowId);
  const text = normalizePeerMessage(message, fromFlowId);
  const queue = pendingMessages.get(targetFlowId) || [];
  queue.push(text);
  pendingMessages.set(targetFlowId, queue);
  return { to: targetFlowId, queued: true };
}

export function takeHostMessage(flowId) {
  let targetFlowId = "";
  try {
    targetFlowId = normalizeFlowId(flowId);
  } catch {
    return "";
  }
  if (!targetFlowId) return "";
  const queue = pendingMessages.get(targetFlowId);
  if (!queue?.length) return "";
  pendingMessages.delete(targetFlowId);
  return queue.join("\n\n");
}

export function normalizeSpawnProfile(opts = {}) {
  try {
    const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
    const env = resolveHostEnvironment(bag);
    return { ...env, cwd: String(bag.cwd ?? "").trim() };
  } catch (error) {
    throw new HostEditError(error instanceof Error ? error.message : String(error));
  }
}

function wrapBashCommandWithCwd(command, cwd) {
  const cwdText = String(cwd ?? "").trim();
  if (!cwdText) return command;
  return `cd ${bashSingleQuote(cwdText)} && ${command}`;
}

function wrapPowerShellCommandWithCwd(command, cwd) {
  const cwdText = String(cwd ?? "").trim();
  if (!cwdText) return command;
  return `Set-Location -LiteralPath ${powershellSingleQuote(cwdText)}; ${command}`;
}

function bashSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function powershellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function buildBashInitCwdCommand(cwd = "") {
  const cwdText = String(cwd ?? "").trim();
  return cwdText ? `cd ${bashSingleQuote(cwdText)} && pwd` : "cd ~ && pwd";
}

function buildPowerShellInitCwdCommand(cwd = "") {
  const cwdText = String(cwd ?? "").trim();
  if (cwdText) {
    return `Set-Location -LiteralPath ${powershellSingleQuote(cwdText)}; (Get-Location).Path`;
  }
  return "Set-Location $HOME; (Get-Location).Path";
}

function encodePowerShellCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

function buildWindowsPowerShellHostCommand() {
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

function spawnWindowsPowerShellHost(exe) {
  return spawn(
    exe,
    [
      "-NoLogo",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encodePowerShellCommand(buildWindowsPowerShellHostCommand()),
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
      },
    },
  );
}

function buildBashRunScript(command, marker) {
  return [
    `__mcp_command=${bashSingleQuote(command)}`,
    'eval "$__mcp_command"',
    "__mcp_status=$?",
    `printf '\\n${marker}:%s\\n' "$__mcp_status"`,
    "unset __mcp_command __mcp_status",
  ].join("\n");
}

function buildPowerShellRunScript(command, marker) {
  const b64 = Buffer.from(String(command), "utf8").toString("base64");
  return `MCPB64:${marker}\u001e${b64}`;
}

const PROCESS_OPTIONS = Object.freeze({
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

function spawnGitBashHost(profile) {
  return spawn(profile.exe, ["--login"], {
    ...PROCESS_OPTIONS,
    env: { ...process.env, AGENT_HARNESS: "host" },
  });
}

function spawnWslBashHost(profile) {
  return spawn(
    "wsl.exe",
    ["-d", profile.distro, "-u", profile.user, "--", "env", "AGENT_HARNESS=host", "bash", "--login"],
    PROCESS_OPTIONS,
  );
}

function spawnPowerShellOneShot(profile, command) {
  return spawn(profile.exe, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
    },
  });
}

function spawnGitBashOneShot(profile, command) {
  return spawn(profile.exe, ["--login", "-c", command], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, AGENT_HARNESS: "host" },
  });
}

function spawnWslBashOneShot(profile, command) {
  return spawn(
    "wsl.exe",
    ["-d", profile.distro, "-u", profile.user, "--", "env", "AGENT_HARNESS=host", "bash", "--login", "-c", command],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
}

const RUNTIME_PROFILE_STRATEGIES = Object.freeze({
  "windows-bash": Object.freeze({
    wrapCommandWithCwd: wrapBashCommandWithCwd,
    buildInitCwdCommand: buildBashInitCwdCommand,
    buildRunScript: buildBashRunScript,
    spawnPersistent: spawnGitBashHost,
    spawnOneShot: spawnGitBashOneShot,
  }),
  "windows-pwsh": Object.freeze({
    wrapCommandWithCwd: wrapPowerShellCommandWithCwd,
    buildInitCwdCommand: buildPowerShellInitCwdCommand,
    buildRunScript: buildPowerShellRunScript,
    spawnPersistent: (profile) => spawnWindowsPowerShellHost(profile.exe),
    spawnOneShot: spawnPowerShellOneShot,
  }),
  "wsl-bash": Object.freeze({
    wrapCommandWithCwd: wrapBashCommandWithCwd,
    buildInitCwdCommand: buildBashInitCwdCommand,
    buildRunScript: buildBashRunScript,
    spawnPersistent: spawnWslBashHost,
    spawnOneShot: spawnWslBashOneShot,
  }),
});

function runtimeStrategyFor(profile) {
  const strategy = RUNTIME_PROFILE_STRATEGIES[profile?.runtime];
  if (!strategy) throw new Error(`profile ${JSON.stringify(profile?.on || "")} has no runtime strategy`);
  return strategy;
}

function truncateText(value, maxChars = WSL_MAX_OUTPUT_CHARS) {
  const text = String(value);
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(Math.max(0, text.length - maxChars)), truncated: true };
}

function normalizeTimeoutMs(timeoutMs) {
  const value = Number(timeoutMs ?? WSL_COMMAND_TIMEOUT_MS);
  if (!Number.isFinite(value) || value <= 0) return WSL_COMMAND_TIMEOUT_MS;
  return Math.min(Math.floor(value), WSL_MAX_COMMAND_TIMEOUT_MS);
}

function publicRunResult(result, env = {}) {
  return {
    id: result.id,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status: result.exitCode,
    timedOut: Boolean(result.timedOut),
    durationMs: result.durationMs,
    stdoutTruncated: Boolean(result.stdoutTruncated),
    stderrTruncated: Boolean(result.stderrTruncated),
    ...(env.on ? { on: env.on, profile: env.profile || env.on, via: env.via } : {}),
  };
}

class HostShellSession {
  constructor({ id, cwd = "", ...profile }) {
    this.id = String(id);
    this.on = profile.on;
    this.profile = profile.profile;
    this.via = profile.via;
    this.shell = profile.shell;
    this.exe = profile.exe || "";
    this.distro = profile.distro;
    this.user = profile.user;
    this.strategy = runtimeStrategyFor(profile);
    this.startedAt = new Date();
    this.lastUsedAt = this.startedAt;
    this.closed = false;
    this.closeReason = "";
    this.queue = Promise.resolve();
    this.proc = this.strategy.spawnPersistent(profile);
    this.currentRun = null;
    this.outputLog = "";
    this.outputTruncated = false;

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => this.handleStdout(chunk));
    this.proc.stderr.on("data", (chunk) => this.handleStderr(chunk));
    this.proc.on("error", (error) => this.handleExit(`spawn error: ${error.message}`));
    this.proc.on("exit", (code, signal) =>
      this.handleExit(`exit code=${code ?? ""} signal=${signal ?? ""}`.trim()),
    );

    this.ready = this.run(this.strategy.buildInitCwdCommand(cwd), { timeoutMs: 10_000, maxOutputChars: 2000 });
  }

  appendOutput(text) {
    const chunk = String(text ?? "");
    if (!chunk) return;
    this.outputLog += chunk;
    if (this.outputLog.length > WSL_MAX_OUTPUT_CHARS) {
      this.outputLog = this.outputLog.slice(this.outputLog.length - WSL_MAX_OUTPUT_CHARS);
      this.outputTruncated = true;
    }
  }

  handleStdout(chunk) {
    if (!this.currentRun) {
      this.appendOutput(chunk);
      return;
    }
    this.currentRun.stdout += chunk;
    this.tryCompleteCurrentRun();
  }

  handleStderr(chunk) {
    if (!this.currentRun) {
      this.appendOutput(chunk);
      return;
    }
    this.currentRun.stderr += chunk;
  }

  handleExit(reason) {
    this.closed = true;
    this.closeReason ||= reason;
    if (this.currentRun) {
      const run = this.currentRun;
      this.currentRun = null;
      clearTimeout(run.timer);
      run.resolve({
        id: this.id,
        stdout: run.stdout,
        stderr: run.stderr,
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - run.startedAt,
      });
    }
  }

  tryCompleteCurrentRun() {
    const run = this.currentRun;
    if (!run) return;
    const match = run.stdout.match(run.endRegex);
    if (!match) return;

    this.currentRun = null;
    clearTimeout(run.timer);
    const stdout = run.stdout.slice(0, match.index).replace(/\r\n/g, "\n");
    const stderr = run.stderr.replace(/\r\n/g, "\n");
    const exitCode = Number(match[1]);
    this.lastUsedAt = new Date();
    this.appendOutput(stdout);
    this.appendOutput(stderr);
    run.resolve({
      id: this.id,
      stdout,
      stderr,
      exitCode: Number.isFinite(exitCode) ? exitCode : null,
      timedOut: false,
      durationMs: Date.now() - run.startedAt,
    });
  }

  async run(line, { timeoutMs, maxOutputChars } = {}) {
    await this.ready?.catch(() => {});
    const next = this.queue.then(() => this.runNow(line, { timeoutMs, maxOutputChars }));
    this.queue = next.catch(() => {});
    return next;
  }

  runNow(line, { timeoutMs, maxOutputChars } = {}) {
    if (this.closed || !this.proc || this.proc.killed) {
      throw new Error(`host session ${this.id} is closed${this.closeReason ? `: ${this.closeReason}` : ""}.`);
    }
    if (this.currentRun) throw new Error(`host session ${this.id} is busy.`);

    const command = String(line ?? "");
    if (!command) throw new Error("host.run requires a non-empty line.");

    const marker = `__MCP_HOST_END_${crypto.randomUUID().replaceAll("-", "")}__`;
    const startedAt = Date.now();
    const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);
    const script = this.strategy.buildRunScript(command, marker);

    return new Promise((resolve) => {
      const finish = (result) => {
        const stdout = truncateText(result.stdout, maxOutputChars);
        const stderr = truncateText(result.stderr, maxOutputChars);
        resolve({
          ...result,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        });
      };

      const run = {
        stdout: "",
        stderr: "",
        endRegex: new RegExp(`\\n?${marker}:(\\d+)\\r?\\n?`),
        startedAt,
        resolve: finish,
        timer: setTimeout(() => {
          if (this.currentRun !== run) return;
          this.currentRun = null;
          void this.close(`line timed out after ${effectiveTimeoutMs}ms`);
          finish({
            id: this.id,
            stdout: run.stdout,
            stderr: run.stderr,
            exitCode: null,
            timedOut: true,
            durationMs: Date.now() - startedAt,
          });
        }, effectiveTimeoutMs),
      };

      this.currentRun = run;
      this.proc.stdin.write(`${script}\n`);
    });
  }

  async close(reason = "closed by request") {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    this.proc.kill();
  }

  info() {
    return {
      id: this.id,
      on: this.on,
      via: this.via,
      profile: this.profile,
      distro: this.distro,
      shell: this.shell,
      user: this.user,
      running: !this.closed,
      closeReason: this.closeReason,
    };
  }
}

function sessionHandle(session) {
  const handle = {
    id: session.id,
    on: session.on,
    via: session.via,
    profile: session.profile,
    distro: session.distro,
    shell: session.shell,
    user: session.user,
    get output() {
      return session.outputLog;
    },
    get outputTruncated() {
      return Boolean(session.outputTruncated);
    },
    read() {
      const text = session.outputLog;
      const truncated = Boolean(session.outputTruncated);
      session.outputLog = "";
      session.outputTruncated = false;
      return { text, truncated };
    },
    run: async (line, opts = {}) => publicRunResult(await session.run(line, opts), session),
    close: async () => closeSessionById(session.id),
  };
  consoleHandles.add(handle);
  return handle;
}

function collectRetainedSessionIds(bag) {
  const ids = new Set();
  if (!bag || typeof bag !== "object") return ids;
  for (const key of Object.keys(bag)) {
    const value = bag[key];
    if (
      (consoleHandles.has(value) || isHostCdpHandle(value) || isHostBrowserSession(value) || isHostFridaHandle(value)) &&
      typeof value.id === "string"
    ) {
      ids.add(value.id);
    }
  }
  return ids;
}

function namespaceConsoleId(flowId) {
  return `c${flowId}`;
}

function ensureNamespace(flowId) {
  const key = String(flowId);
  let slot = namespaces.get(key);
  if (!slot) {
    slot = { bag: Object.create(null), consoleSession: null, workspace: null, mcpReadmeDigests: new Map() };
    namespaces.set(key, slot);
  }
  return slot;
}

function detachConsoleFromNamespaces(session) {
  for (const slot of namespaces.values()) {
    if (slot.consoleSession === session) slot.consoleSession = null;
  }
}

async function ensureSession(id, opts = {}) {
  const key = String(id);
  const existing = sessions.get(key);
  if (existing && !existing.closed) return existing;
  if (existing?.closed) sessions.delete(key);
  const profile = normalizeSpawnProfile(opts);
  const session = new HostShellSession({ id: key, ...profile });
  sessions.set(key, session);
  await session.ready;
  return session;
}

async function closeSessionById(id) {
  const session = sessions.get(String(id));
  if (session) {
    await session.close();
    sessions.delete(session.id);
    detachConsoleFromNamespaces(session);
    return { id: session.id, closed: true };
  }
  await closeHostCdpSession(id);
  await closeHostBrowserSession(id);
  await closeHostFridaSession(id);
  return { id: String(id), closed: true };
}

async function closeUnretainedExtras(extraIds, bag) {
  const retained = collectRetainedSessionIds(bag);
  await Promise.all(
    [...extraIds].filter((id) => !retained.has(id)).map((id) => closeSessionById(id).catch(() => {})),
  );
}

async function clearNamespace(flowId) {
  const slot = namespaces.get(String(flowId));
  if (!slot) return { id: String(flowId), closed: true };
  const ids = collectRetainedSessionIds(slot.bag);
  if (slot.consoleSession?.id) ids.add(slot.consoleSession.id);
  else ids.add(namespaceConsoleId(flowId));
  namespaces.delete(String(flowId));
  pendingMessages.delete(String(flowId));
  await Promise.all([...ids].map((id) => closeSessionById(id).catch(() => {})));
  return { id: String(flowId), closed: true };
}

function withWorkspaceCwd(flowId, opts = {}) {
  const profile = normalizeSpawnProfile(opts);
  if (profile.cwd) return opts;
  const workspace = ensureNamespace(flowId).workspace;
  if (!workspace) return opts;
  return { ...opts, cwd: cwdForProfile(workspace, profile) };
}

function hostFs(flowId) {
  return createHostFsApi(ensureNamespace(flowId));
}

function requireOpenProfile(opts, label) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts) || opts.on == null || String(opts.on).trim() === "") {
    throw new HostEditError(`${label} requires { on }. Examples: { on: "windows-bash" }, { on: "windows-pwsh" }, { on: "wsl-ubuntu" }.`);
  }
  return opts;
}

function namespaceConsoleHandle(flowId) {
  const consoleId = namespaceConsoleId(flowId);
  return {
    get id() {
      return ensureNamespace(flowId).consoleSession?.id || consoleId;
    },
    get on() {
      return ensureNamespace(flowId).consoleSession?.on || null;
    },
    get via() {
      return ensureNamespace(flowId).consoleSession?.via || null;
    },
    get profile() {
      return ensureNamespace(flowId).consoleSession?.profile || null;
    },
    get distro() {
      return ensureNamespace(flowId).consoleSession?.distro || null;
    },
    get shell() {
      return ensureNamespace(flowId).consoleSession?.shell || null;
    },
    get user() {
      return ensureNamespace(flowId).consoleSession?.user || null;
    },
    get output() {
      return ensureNamespace(flowId).consoleSession?.outputLog || "";
    },
    get outputTruncated() {
      return Boolean(ensureNamespace(flowId).consoleSession?.outputTruncated);
    },
    read() {
      const session = ensureNamespace(flowId).consoleSession;
      if (!session) return { text: "", truncated: false };
      const text = session.outputLog;
      const truncated = Boolean(session.outputTruncated);
      session.outputLog = "";
      session.outputTruncated = false;
      return { text, truncated };
    },
    async run(first, second) {
      const slot = ensureNamespace(flowId);
      if (slot.consoleSession && !slot.consoleSession.closed) {
        if (typeof first !== "string") {
          throw new HostEditError(
            `host.ns.console is already on ${JSON.stringify(slot.consoleSession.on)}; pass the command line as the first argument`,
            flowId,
          );
        }
        return publicRunResult(await slot.consoleSession.run(first, second || {}), slot.consoleSession);
      }
      let parsed;
      try {
        parsed = requireProfileLine(first, second, "host.ns.console.run");
      } catch (error) {
        throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
      }
      const session = await ensureSession(consoleId, withWorkspaceCwd(flowId, parsed.profile));
      slot.consoleSession = session;
      return publicRunResult(
        await session.run(parsed.line, {
          timeoutMs: parsed.profile.timeoutMs,
          maxOutputChars: parsed.profile.maxOutputChars,
        }),
        session,
      );
    },
    async close() {
      return closeSessionById(consoleId);
    },
  };
}

function createNamespaceApi(flowId) {
  const slot = ensureNamespace(flowId);
  return new Proxy(slot.bag, {
    get(target, prop, receiver) {
      if (prop === "console") return namespaceConsoleHandle(flowId);
      if (prop === "mcp") return createHostMcpApi(slot.mcpReadmeDigests);
      if (prop === "workspace") return hostFs(flowId).workspace;
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value) {
      if (prop === "console" || prop === "mcp" || prop === "workspace") return false;
      target[prop] = value;
      return true;
    },
    has(target, prop) {
      if (prop === "console" || prop === "mcp" || prop === "workspace") return true;
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      return [...Reflect.ownKeys(target), "console", "mcp", "workspace"];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "console") return { configurable: true, enumerable: true, value: namespaceConsoleHandle(flowId) };
      if (prop === "mcp") return { configurable: true, enumerable: true, value: createHostMcpApi(slot.mcpReadmeDigests) };
      if (prop === "workspace") return { configurable: true, enumerable: true, value: hostFs(flowId).workspace };
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

function runOneShot(line, opts = {}) {
  const command = String(line ?? "");
  if (!command) throw new Error("host.run requires a non-empty line.");
  const profile = normalizeSpawnProfile(opts);
  const strategy = runtimeStrategyFor(profile);
  const startedAt = Date.now();
  const effectiveTimeoutMs = normalizeTimeoutMs(opts.timeoutMs);
  const proc = strategy.spawnOneShot(profile, strategy.wrapCommandWithCwd(command, profile.cwd));
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  proc.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (exitCode, timedOut) => {
      if (settled) return;
      settled = true;
      const out = truncateText(stdout, opts.maxOutputChars);
      const err = truncateText(stderr, opts.maxOutputChars);
      resolve(
        publicRunResult(
          {
            id: "run",
            stdout: out.text,
            stderr: err.text,
            exitCode,
            timedOut,
            durationMs: Date.now() - startedAt,
            stdoutTruncated: out.truncated,
            stderrTruncated: err.truncated,
          },
          profile,
        ),
      );
    };
    const timer = setTimeout(() => {
      proc.kill();
      finish(null, true);
    }, effectiveTimeoutMs);
    proc.on("error", (error) => {
      clearTimeout(timer);
      stderr += error.message;
      finish(null, false);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      finish(Number.isInteger(code) ? code : null, false);
    });
  });
}

export function createHostApi(
  flowId,
  applyGate = { active: true, extraIds: new Set(), observations: [], deadlineMs: DEFAULT_EDIT_TIMEOUT_MS },
) {
  if (!flowId) throw new HostEditError("flow id is required");
  if (!applyGate.observations) applyGate.observations = [];
  const fsFor = () => hostFs(flowId);
  const hostApi = {
    id: flowId,
    profile: HOST_PROFILE,
    distro: HOST_DISTRO,
    user: HOST_USER,
    get environments() {
      return listHostEnvironments();
    },
    ns: createNamespaceApi(flowId),
    get workspace() {
      return fsFor().workspace;
    },
    read(...args) {
      return fsFor().read(...args);
    },
    write(...args) {
      return fsFor().write(...args);
    },
    replace(...args) {
      return fsFor().replace(...args);
    },
    patch(...args) {
      return fsFor().patch(...args);
    },
    observe: {
      async image(input, opts = {}) {
        if (!applyGate.active) {
          throw new HostEditError("host.observe.image is only valid during this apply", flowId);
        }
        let decoded;
        try {
          decoded = decodeObservedImage(input);
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
        if (decoded.path) {
          let bytes;
          try {
            bytes = await fsFor().readBytes(decoded.path, opts);
          } catch (error) {
            throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
          }
          try {
            decoded = decodeObservedImage(bytes);
          } catch (error) {
            throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
          }
        }
        applyGate.observations.push({ observe: "image", mimeType: decoded.mimeType, bytes: decoded.bytes });
        return decoded.stub;
      },
      async audio(input, opts = {}) {
        if (!applyGate.active) {
          throw new HostEditError("host.observe.audio is only valid during this apply", flowId);
        }
        let decoded;
        try {
          decoded = decodeObservedAudio(input);
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
        if (decoded.path) {
          let bytes;
          try {
            bytes = await fsFor().readBytes(decoded.path, opts);
          } catch (error) {
            throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
          }
          try {
            decoded = decodeObservedAudio(bytes);
          } catch (error) {
            throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
          }
        }
        applyGate.observations.push({ observe: "audio", mimeType: decoded.mimeType, bytes: decoded.bytes });
        return decoded.stub;
      },
    },
    async open(opts = {}) {
      if (!applyGate.active) {
        throw new HostEditError("host.open is only valid during this apply", flowId);
      }
      const id = allocateInternalSessionId();
      applyGate.extraIds.add(id);
      const session = await ensureSession(id, withWorkspaceCwd(flowId, requireOpenProfile(opts, "host.open")));
      return sessionHandle(session);
    },
    cdp: {
      async list(opts = {}) {
        return listHostCdpTargets(opts);
      },
      async attach(opts = {}) {
        if (!applyGate.active) {
          throw new HostEditError("host.cdp.attach is only valid during this apply", flowId);
        }
        const handle = await attachHostCdp(opts);
        applyGate.extraIds.add(handle.id);
        return handle;
      },
      async newPage(url, opts = {}) {
        if (!applyGate.active) {
          throw new HostEditError("host.cdp.newPage is only valid during this apply", flowId);
        }
        const handle = await openHostCdpPage(url, opts);
        applyGate.extraIds.add(handle.id);
        return handle;
      },
    },
    browser: {
      async launch(opts = {}) {
        if (!applyGate.active) {
          throw new HostEditError("host.browser.launch is only valid during this apply", flowId);
        }
        const handle = await launchHostBrowser(opts, { timeoutMs: applyGate.deadlineMs });
        applyGate.extraIds.add(handle.id);
        return handle;
      },
    },
    gui: createHostGuiApi(),
    desktop: createHostDesktopApi(),
    frida: {
      async list() {
        if (!applyGate.active) {
          throw new HostEditError("host.frida.list is only valid during this apply", flowId);
        }
        try {
          return await listHostFridaProcesses();
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
      },
      async attach(target) {
        if (!applyGate.active) {
          throw new HostEditError("host.frida.attach is only valid during this apply", flowId);
        }
        try {
          const handle = await attachHostFrida(target);
          applyGate.extraIds.add(handle.id);
          return handle;
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
      },
    },
    elevated: {
      list() {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.list is only valid during this apply", flowId);
        }
        return listElevatedCapabilities();
      },
      doc(name) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.doc is only valid during this apply", flowId);
        }
        try {
          return readElevatedDoc(name);
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
      },
      source(name) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.source is only valid during this apply", flowId);
        }
        try {
          return readElevatedSource(name);
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
      },
      async register(input) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.register is only valid during this apply", flowId);
        }
        try {
          return await registerElevatedCapability(input);
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
      },
      async load(name, opts) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.load is only valid during this apply", flowId);
        }
        try {
          return await loadElevatedCapability(name, hostApi, opts);
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
      },
      remove(name) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.remove is only valid during this apply", flowId);
        }
        try {
          return removeElevatedCapability(name);
        } catch (error) {
          throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
        }
      },
    },
    async run(profile, line) {
      try {
        const parsed = requireProfileLine(profile, line, "host.run");
        return await runOneShot(parsed.line, withWorkspaceCwd(flowId, parsed.profile));
      } catch (error) {
        throw new HostEditError(error instanceof Error ? error.message : String(error), flowId);
      }
    },
    message(targetId, message) {
      return queueHostMessage(flowId, targetId, message);
    },
    async close() {
      return clearNamespace(flowId);
    },
    list() {
      return [...sessions.values()].filter((session) => !session.closed).map((session) => session.info());
    },
  };
  return hostApi;
}

function freezeResult(value) {
  return freezeJsonValue(value);
}

function normalizeEditTimeoutMs(timeoutMs) {
  const value = Number(timeoutMs ?? DEFAULT_EDIT_TIMEOUT_MS);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_EDIT_TIMEOUT_MS;
  return Math.min(Math.floor(value), MAX_EDIT_TIMEOUT_MS);
}

export async function closeAllHostSessions(reason = "runtime shutdown") {
  const open = [...sessions.values()];
  sessions.clear();
  namespaces.clear();
  pendingMessages.clear();
  await Promise.all(open.map((session) => session.close(reason).catch(() => {})));
  await closeAllHostCdpSessions();
  await closeAllHostBrowserSessions();
  await closeAllHostFridaSessions();
  await closeHostGuiWorker();
}

function createDeadlineControl(deadlineMs, sessionId) {
  let remaining = deadlineMs;
  let timer = null;
  let rejectExpired = null;
  let pauseCount = 0;
  let sliceStarted = Date.now();
  let settled = false;
  const expired = new Promise((_, reject) => {
    rejectExpired = reject;
  });
  function fail() {
    if (settled) return;
    settled = true;
    rejectExpired(new HostEditError(`host apply deadline exceeded after ${deadlineMs}ms`, sessionId));
  }
  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
  function arm() {
    clearTimer();
    if (pauseCount > 0 || settled) return;
    remaining = Math.max(0, remaining);
    if (remaining === 0) {
      fail();
      return;
    }
    sliceStarted = Date.now();
    timer = setTimeout(fail, remaining);
  }
  function pause() {
    if (settled) return;
    if (pauseCount === 0 && timer) {
      remaining -= Date.now() - sliceStarted;
      remaining = Math.max(0, remaining);
      clearTimer();
    }
    pauseCount += 1;
  }
  function resume() {
    if (settled) return;
    if (pauseCount === 0) return;
    pauseCount -= 1;
    if (pauseCount === 0) arm();
  }
  arm();
  return {
    expired,
    pause,
    resume,
    dispose() {
      settled = true;
      clearTimer();
    },
  };
}

function createBangDispatcher(host, cells, sessionId) {
  const requireCell = (index, operation) => {
    const cell = cells[index];
    if (!cell || cell.operation !== operation) {
      throw new HostEditError(`invalid internal bang cell ${index} for ${operation}`, sessionId);
    }
    return cell;
  };
  const requireConsole = (cell, handle) => {
    if (!consoleHandles.has(handle)) {
      throw new HostEditError(`bang console target ${cell.target} is not a Host console`, sessionId);
    }
    if (cell.profile && handle.on !== cell.profile) {
      throw new HostEditError(
        `bang console target ${cell.target} uses ${JSON.stringify(handle.on)}, not ${JSON.stringify(cell.profile)}`,
        sessionId,
      );
    }
    return handle;
  };
  return Object.freeze({
    run(index) {
      const cell = requireCell(index, "run");
      return host.run({ on: cell.profile }, cell.payload);
    },
    write(index) {
      const cell = requireCell(index, "write");
      return host.write({ on: cell.profile }, cell.path, cell.payload);
    },
    patch(index) {
      const cell = requireCell(index, "patch");
      return host.patch({ on: cell.profile }, cell.payload);
    },
    open(index) {
      const cell = requireCell(index, "console");
      if (!cell.profile || cell.shorthand) {
        throw new HostEditError(`bang console cell ${index} cannot create a console`, sessionId);
      }
      return host.open({ on: cell.profile });
    },
    console(index, handle) {
      const cell = requireCell(index, "console");
      if (handle == null) {
        throw new HostEditError(`bang console target ${cell.target} does not exist`, sessionId);
      }
      return requireConsole(cell, handle).run(cell.payload);
    },
  });
}

const STRING_SEEK_BRIDGE = "__hostStringSeekBridge";

function installStringSeek(sandbox) {
  Object.defineProperty(sandbox, STRING_SEEK_BRIDGE, {
    value: seekText,
    configurable: true,
  });
  try {
    vm.runInContext(
      `((helper) => {
        Object.defineProperty(String.prototype, "seek", {
          value: function seek(patterns, options) {
            "use strict";
            if (this === null || this === undefined) {
              throw new TypeError("String.prototype.seek called on null or undefined.");
            }
            return helper(String(this), patterns, options);
          },
          enumerable: false,
          writable: true,
          configurable: true,
        });
      })(globalThis[${JSON.stringify(STRING_SEEK_BRIDGE)}]);`,
      sandbox,
    );
  } finally {
    delete sandbox[STRING_SEEK_BRIDGE];
  }
}

async function runEphemeralJs(
  host,
  consoleProxy,
  source,
  dispatcher,
  dispatcherName,
  deadlineMs,
  sessionId,
  applyGate,
) {
  const sandbox = { host, console: consoleProxy };
  vm.createContext(sandbox, { name: `host-js:${sessionId}` });
  installStringSeek(sandbox);
  const deadline = createDeadlineControl(deadlineMs, sessionId);
  const gateStore = {
    pauseDeadline: () => deadline.pause(),
    resumeDeadline: () => deadline.resume(),
  };
  if (applyGate) {
    applyGate.sandbox = sandbox;
    applyGate.pauseDeadline = gateStore.pauseDeadline;
    applyGate.resumeDeadline = gateStore.resumeDeadline;
  }
  try {
    return await turnstileApplyGate.run(gateStore, () => {
      const run = vm.runInContext(`(async (${dispatcherName}) => {\n${source}\n})`, sandbox);
      const pending = run(dispatcher);
      return Promise.race([pending, deadline.expired]);
    });
  } finally {
    deadline.dispose();
  }
}

const observedMedia = new WeakMap();

function wrapEditResult(sessionId, value, logs, observations = [], message = "") {
  const frozen = freezeResult(value);
  const payload = { id: sessionId, value: frozen };
  if (message) payload.message = message;
  if (logs.length > 0) payload.logs = logs;
  if (observations.length > 0) {
    payload.observe = observations.map((item) => ({
      observe: item.observe,
      mimeType: item.mimeType,
      bytes: item.bytes.length,
    }));
    observedMedia.set(
      payload,
      observations.map((item) => ({ observe: item.observe, mimeType: item.mimeType, bytes: item.bytes })),
    );
  }
  return payload;
}

export function hostEditToMcpResult(result) {
  return mcpContentFromHostEdit(result, observedMedia.get(result) || []);
}

function failWithSession(sessionId, error) {
  if (error instanceof HostEditError) {
    if (!error.sessionId) error.sessionId = sessionId;
    throw error;
  }
  throw new HostEditError(error instanceof Error ? error.message : String(error), sessionId);
}

/**
 * Run a host-console snippet against one flow slot.
 * Omit `id` to allocate; always returned. Same `id` isolates this agent's
 * `host.ns` from others. `host.run` is always one-shot. Persistent shells
 * hang on `host.ns` (default `host.ns.console` after `run({ on }, line)`, or
 * `host.open({ on })` handles assigned to own keys of `host.ns`). Each apply
 * is a new JS evaluation.
 */
export async function runHostEdit(edit, { timeoutMs, id } = {}) {
  const source = String(edit ?? "");
  if (!source.trim()) throw new HostEditError("edit must be a non-empty string.", normalizeFlowId(id));
  if (source.length > MAX_EDIT_CHARS) {
    throw new HostEditError(`edit exceeds ${MAX_EDIT_CHARS} characters.`, normalizeFlowId(id));
  }

  const sessionId = normalizeFlowId(id) || allocateFlowId();
  let bang;
  try {
    bang = transformBangCells(source);
  } catch (error) {
    failWithSession(sessionId, error);
  }
  const deadlineMs = normalizeEditTimeoutMs(timeoutMs);
  const logs = [];
  const applyGate = { active: true, extraIds: new Set(), observations: [], deadlineMs };
  const host = createHostApi(sessionId, applyGate);
  const bangDispatcher = createBangDispatcher(host, bang.cells, sessionId);
  const consoleProxy = {
    log: (...args) => logs.push(args.map((item) => String(item)).join(" ")),
    info: (...args) => logs.push(args.map((item) => String(item)).join(" ")),
    warn: (...args) => logs.push(args.map((item) => String(item)).join(" ")),
    error: (...args) => logs.push(args.map((item) => String(item)).join(" ")),
  };

  let value;
  try {
    value = await runEphemeralJs(
      host,
      consoleProxy,
      bang.transformedSource,
      bangDispatcher,
      bang.dispatcherName,
      deadlineMs,
      sessionId,
      applyGate,
    );
  } catch (error) {
    failWithSession(sessionId, error);
  } finally {
    applyGate.active = false;
    const bag = namespaces.get(sessionId)?.bag;
    await closeUnretainedExtras(applyGate.extraIds, bag);
  }
  return wrapEditResult(sessionId, value, logs, applyGate.observations, takeHostMessage(sessionId));
}
