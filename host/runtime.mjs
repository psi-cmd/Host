import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { HOST_COMMAND_TIMEOUT_MS, HOST_MAX_COMMAND_TIMEOUT_MS, HOST_MAX_OUTPUT_CHARS } from "./defaults.mjs";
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
import { storeHostMedia } from "./media-store.mjs";
import { encodePowerShellCommand, psSingleQuote, shSingleQuote } from "./shell-quote.mjs";
import { FLOW_ID_RULE, isValidFlowId } from "./flow-id.mjs";
import { errorCodeOf, GENERIC_ERROR_CODE, HostError } from "./errors.mjs";
import {
  forgetFlowApplyActivity,
  hasFlowApplyActivity,
  markFlowApplyFinished,
  markFlowApplyStarted,
  markFlowMailClaimed,
  readFlowApplyActivity,
} from "./flow-activity.mjs";
import { BangSyntaxError, transformBangCells } from "./bang.mjs";
import { bangTraceArgs, bangTraceLabel, createApplyTrace, createTracedHostApi } from "./apply-trace.mjs";
import { createHostLinkFileOps } from "./link-files.mjs";
import { cachedProfileHelperExists, injectCachedProfileHelper, profileHelperRepairError } from "./profile-helper-inject.mjs";
import { seekText } from "./seek.mjs";
import { appendHostMail, readHostMailHistory } from "./mail-store.mjs";
import { spawnElevatedPowerShellHost } from "./windows-elevated-pwsh.mjs";
import { readLastHostApplyAt } from "./apply-log.mjs";
import {
  completeHostTask,
  getHostTask,
  messageHostTask,
  peekHostTasks,
  pickHostTask,
  submitHostTask,
} from "./task-store.mjs";
import { invalidateReadmeReceipt, restoreReadmeReceipt } from "./readme-receipts.mjs";
import {
  listElevatedCapabilities,
  loadElevatedCapability,
  readElevatedDoc,
  readElevatedSource,
  registerElevatedCapability,
} from "./elevated.mjs";

export const HOST_DISTRO = process.platform === "win32" ? "Windows" : process.env.WSL_DISTRO_NAME || "WSL";
export const HOST_PROFILE = process.platform === "win32" ? "windows-bash" : wslEnvironmentOn(HOST_DISTRO);
export const HOST_USER = process.platform === "win32" ? process.env.USERNAME || process.env.USER || "Windows" : process.env.USER || "WSL";
export const DEFAULT_EDIT_TIMEOUT_MS = 25_000;
export const MAX_EDIT_TIMEOUT_MS = 30_000;
export const MAX_EDIT_CHARS = 100_000;
export const MAX_PEER_MESSAGE_CHARS = 100_000;
export const DEFAULT_INBOX_WAIT_TIMEOUT_MS = 600_000;
export const MAX_INBOX_WAIT_TIMEOUT_MS = 0x7fffffff;

const PROFILE_NAME_RE = /^[a-z][a-z0-9-]*$/;
const sessions = new Map();
const namespaces = new Map();
const connectedProfiles = new Map();
const connectedProfileHelperInjections = new Map();
const pendingMessages = new Map();
const inboxWaiters = new Map();
const inboxOnMailAfterApplyCallbacks = new Map();
const inboxOnMailCallbacks = new Map();
const inboxOnMailAfterApplyErrors = new Map();
const activeFlowApplies = new Map();
const reservedFlowIds = new Set();
let nextPeerMessageSequence = 1;
const consoleHandles = new WeakSet();
const RAW_BANG_RUN = Symbol("host.raw-bang-run");
const UNBOUND_BANG_CELL_TEXT_BUDGET_CHARS = 8_000;
const UNBOUND_BANG_APPLY_TEXT_BUDGET_CHARS = 16_000;
const UNBOUND_BANG_MIDDLE_MARKER = "\n... <middle omitted> ...\n";

const ADMIN_PWSH_BANG_HINT = [
  "windows-pwsh-admin command execution is raw-bang-console-only to avoid JavaScript string/template escaping before privileged execution.",
  "Creating/binding the console with JavaScript is allowed:",
  "host.ns.admin = await host.open({ on: \"windows-pwsh-admin\" });",
  "Run privileged PowerShell only with a first-column bang cell; append a result variable when you need the run record:",
  "! host.ns.admin adminResult",
  "<PowerShell payload>",
  "! <EOF>",
  "Then inspect adminResult.status / .stdout / .stderr / .error in JavaScript.",
  "A full ! windows-pwsh-admin console <target> cell is also valid and creates the same kind of console.",
  "If an earlier apply returned waiting for UAC, do not issue another UAC request. After the user approves the existing prompt, repeat host.open on the same flow to bind/reclaim the same pending admin session, then use the bang target; Host does not launch another UAC request.",
].join("\n");

const RAW_BANG_RUN_HINT =
  "This shell parse failure may be genuine shell syntax, but an inline command passed through JavaScript can also be changed by string/template escaping. " +
  "Inspect the exact command; if escaping is plausible, retry with a first-column raw bang run/console cell so the command reaches the shell literally.";

export class HostEditError extends HostError {
  constructor(message, sessionId = "", { code, cause, details } = {}) {
    super(code || GENERIC_ERROR_CODE, message, { cause, details, flowId: sessionId || undefined });
    this.name = "HostEditError";
    this.sessionId = sessionId || "";
  }

  /** Bind any error to a flow while keeping its code, details and cause. */
  static wrap(error, sessionId = "") {
    return new HostEditError(error instanceof Error ? error.message : String(error), sessionId, {
      code: errorCodeOf(error) || undefined,
      cause: error,
      details: error?.details,
    });
  }
}

export function normalizeFlowId(id) {
  if (id == null) return "";
  const text = String(id).trim();
  if (!text) return "";
  if (!isValidFlowId(text)) {
    throw new HostEditError(
      `host id must be ${FLOW_ID_RULE}; got ${JSON.stringify(text)}`,
    );
  }
  return text;
}

function flowIdOccupied(flowId) {
  const id = String(flowId || "");
  return reservedFlowIds.has(id)
    || namespaces.has(id)
    || pendingMessages.has(id)
    || inboxWaiters.has(id)
    || inboxOnMailAfterApplyCallbacks.has(id)
    || inboxOnMailCallbacks.has(id)
    || activeFlowApplies.has(id)
    || hasFlowApplyActivity(id);
}

export function allocateFlowId() {
  for (let attempt = 0; attempt < 128; attempt += 1) {
    const candidate = `h${crypto.randomBytes(4).toString("hex")}`;
    if (!flowIdOccupied(candidate)) return candidate;
  }
  throw new HostEditError("could not allocate an unused Host flow id");
}

export function hasHostFlow(flowId) {
  const id = normalizeFlowId(flowId);
  return Boolean(id && flowIdOccupied(id));
}

function reserveFlowId() {
  const id = allocateFlowId();
  reservedFlowIds.add(id);
  return id;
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

export function takeHostMail(flowId) {
  let targetFlowId = "";
  try {
    targetFlowId = normalizeFlowId(flowId);
  } catch {
    return [];
  }
  if (!targetFlowId) return [];
  const queue = pendingMessages.get(targetFlowId);
  if (!queue?.length) return [];
  pendingMessages.delete(targetFlowId);
  markFlowMailClaimed(targetFlowId);
  return queue.map((item) => Object.freeze({ from: item.from, text: item.text }));
}

function newestPendingMessageSequence(flowId) {
  const queue = pendingMessages.get(flowId);
  return queue?.length ? queue[queue.length - 1].sequence : 0;
}

function normalizeInboxSenderFilter(options, flowId) {
  if (options == null) return null;
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new HostEditError("host.inbox.pendingCount expects an optional { from } object.", flowId);
  }
  const unknown = Object.keys(options).filter((key) => key !== "from");
  if (unknown.length) {
    throw new HostEditError(`host.inbox.pendingCount does not accept option(s): ${unknown.join(", ")}`, flowId);
  }
  if (options.from == null) return null;
  const values = Array.isArray(options.from) ? options.from : [options.from];
  const senders = new Set();
  for (const value of values) {
    const sender = normalizeFlowId(value);
    if (!sender) throw new HostEditError("host.inbox.pendingCount from must contain flow ids.", flowId);
    senders.add(sender);
  }
  return senders;
}

function pendingMailSummary(flowId, senderFilter = null) {
  const queue = pendingMessages.get(flowId) || [];
  let count = 0;
  let sequence = 0;
  const senders = new Set();
  for (const item of queue) {
    if (senderFilter && !senderFilter.has(item.from)) continue;
    count += 1;
    sequence = Math.max(sequence, Number(item.sequence) || 0);
    senders.add(item.from);
  }
  return Object.freeze({ pending: count, sequence, senders: Object.freeze([...senders]) });
}

function normalizeInboxWaitTimeoutMs(options, flowId) {
  if (options == null) return DEFAULT_INBOX_WAIT_TIMEOUT_MS;
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new HostEditError("host.inbox.wait expects an optional { timeoutMs } object.", flowId);
  }
  const unknown = Object.keys(options).filter((key) => key !== "timeoutMs");
  if (unknown.length) {
    throw new HostEditError(`host.inbox.wait does not accept option(s): ${unknown.join(", ")}`, flowId);
  }
  if (options.timeoutMs == null) return DEFAULT_INBOX_WAIT_TIMEOUT_MS;
  const value = Number(options.timeoutMs);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_INBOX_WAIT_TIMEOUT_MS) {
    throw new HostEditError(
      `host.inbox.wait timeoutMs must be from 1 through ${MAX_INBOX_WAIT_TIMEOUT_MS}.`,
      flowId,
    );
  }
  return Math.floor(value);
}

function dispatchInboxWaiterIfReady(flowId) {
  const waiter = inboxWaiters.get(flowId);
  if (!waiter) return false;
  const sequence = newestPendingMessageSequence(flowId);
  if (sequence <= waiter.afterSequence) return false;
  inboxWaiters.delete(flowId);
  clearTimeout(waiter.timer);
  waiter.resolve(sequence);
  return true;
}

function cancelInboxWaiter(flowId, reason = "Host inbox wait cancelled") {
  const waiter = inboxWaiters.get(String(flowId));
  if (!waiter) return false;
  inboxWaiters.delete(String(flowId));
  clearTimeout(waiter.timer);
  waiter.cancel(reason);
  return true;
}

function flowIsActive(flowId) {
  return (activeFlowApplies.get(flowId) || 0) > 0;
}

export { readFlowApplyActivity as readHostFlowApplyActivity };

function dispatchInboxOnMailAfterApplyIfReady(flowId) {
  if (flowIsActive(flowId)) return false;
  const callback = inboxOnMailAfterApplyCallbacks.get(flowId);
  const queue = pendingMessages.get(flowId);
  if (typeof callback !== "function" || !queue?.length) return false;
  inboxOnMailAfterApplyCallbacks.delete(flowId);
  void Promise.resolve()
    .then(() => callback(Object.freeze({ pending: queue.length })))
    .catch((error) => {
      inboxOnMailAfterApplyErrors.set(flowId, error instanceof Error ? error.message : String(error));
    });
  return true;
}

function dispatchInboxOnMailIfReady(flowId) {
  if (flowIsActive(flowId)) return false;
  const listener = inboxOnMailCallbacks.get(flowId);
  if (!listener || typeof listener.callback !== "function" || listener.inFlight) return false;
  const summary = pendingMailSummary(flowId);
  if (!summary.pending || summary.sequence <= listener.lastDeliveredSequence) return false;
  listener.inFlight = true;
  let outcome;
  try {
    outcome = listener.callback(summary);
  } catch (error) {
    listener.inFlight = false;
    inboxOnMailAfterApplyErrors.set(flowId, error instanceof Error ? error.message : String(error));
    return false;
  }
  void Promise.resolve(outcome)
    .then(() => {
      if (inboxOnMailCallbacks.get(flowId) !== listener) return;
      listener.lastDeliveredSequence = Math.max(listener.lastDeliveredSequence, summary.sequence);
      listener.inFlight = false;
      dispatchInboxOnMailIfReady(flowId);
    })
    .catch((error) => {
      if (inboxOnMailCallbacks.get(flowId) !== listener) return;
      listener.inFlight = false;
      inboxOnMailAfterApplyErrors.set(flowId, error instanceof Error ? error.message : String(error));
    });
  return true;
}

function setInboxOnMailListener(flowId, callback) {
  const id = normalizeFlowId(flowId);
  if (!id) throw new HostEditError("host inbox listener requires a valid flow id.", String(flowId || ""));
  if (callback === null) {
    const cancelled = inboxOnMailCallbacks.delete(id);
    return { cancelled };
  }
  if (typeof callback !== "function") throw new HostEditError("host inbox listener requires a callback function or null to cancel.", id);
  const previous = inboxOnMailCallbacks.get(id);
  inboxOnMailCallbacks.set(id, {
    callback,
    lastDeliveredSequence: Math.max(0, Number(previous?.lastDeliveredSequence) || 0),
    inFlight: false,
  });
  dispatchInboxOnMailIfReady(id);
  return { armed: true, persistent: true, event: "mail", id };
}

function queueHostMessage(fromFlowId, targetId, message) {
  const targetFlowId = normalizeFlowId(targetId);
  if (!targetFlowId) throw new HostEditError("host.message requires a target flow id.", fromFlowId);
  const text = normalizePeerMessage(message, fromFlowId);
  appendHostMail({ from: String(fromFlowId), to: targetFlowId, text });
  const queue = pendingMessages.get(targetFlowId) || [];
  queue.push(Object.freeze({ sequence: nextPeerMessageSequence++, from: String(fromFlowId), text }));
  pendingMessages.set(targetFlowId, queue);
  dispatchInboxWaiterIfReady(targetFlowId);
  dispatchInboxOnMailAfterApplyIfReady(targetFlowId);
  dispatchInboxOnMailIfReady(targetFlowId);
  return { from: String(fromFlowId), to: targetFlowId, queued: true };
}

// Every profile name resolves to a driver, and the kernel dispatches only on
// what the driver declares:
//   { on, info, capabilities, rawBangOnly, consoleScope,
//     bind(bag) -> target, run(target, line, opts, id), open(id, target),
//     files(context) -> fileOps | null, inject?(options) }
// `info` is the public host.profiles.list()/get() row. `capabilities` is what
// the kernel may use, which can exceed the public list (windows-pwsh-admin
// lists only "console" but has always accepted file access).
// Resolution keeps its historical precedence: flow-local, HostLink, built-in.
// Registration rejects colliding names, so the order only matters for a
// built-in that was unavailable when a same-named profile was registered.

function profileOnOf(opts) {
  const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
  return String(bag.on ?? "").trim().toLowerCase();
}

/** The flow-local or HostLink driver for a name, or null for built-in/unknown names. */
function registeredProfileDriver(on, flowProfiles = null) {
  const flowLocal = flowProfiles?.get?.(on);
  if (flowLocal) return adapterProfileDriver(flowLocal);
  const connected = connectedProfiles.get(on);
  return connected ? connectedProfileDriver(connected) : null;
}

function lookupProfileDriver(on, flowProfiles = null) {
  return registeredProfileDriver(on, flowProfiles) || localProfileDriver(on);
}

function capabilityMissing(on, capability) {
  return new HostError("PROFILE_CAPABILITY_MISSING", `profile ${JSON.stringify(on)} does not provide ${capability}`, {
    details: { on, capability },
  });
}

function bindProfile(opts = {}, flowProfiles = null) {
  try {
    const bag = opts && typeof opts === "object" && !Array.isArray(opts) ? opts : {};
    const driver = lookupProfileDriver(profileOnOf(bag), flowProfiles);
    return { driver, target: driver.bind(bag) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/is not an environment|unknown environment/.test(message)) throw new HostEditError(message);
    const live = [...new Set([...(flowProfiles?.keys?.() ?? []), ...connectedProfiles.keys()])].sort();
    throw new HostEditError(
      `${message}. Connected HostLink and flow-local profiles right now: ${live.length ? live.join(", ") : "none"}; a HostLink machine appears only while its client is connected (check host.profiles.list()).`,
    );
  }
}

export function normalizeSpawnProfile(opts = {}, dynamicProfiles = null) {
  return bindProfile(opts, dynamicProfiles).target;
}

function wrapBashCommandWithCwd(command, cwd) {
  const cwdText = String(cwd ?? "").trim();
  if (!cwdText) return command;
  return `cd ${shSingleQuote(cwdText)} && ${command}`;
}

function wrapPowerShellCommandWithCwd(command, cwd) {
  const cwdText = String(cwd ?? "").trim();
  if (!cwdText) return command;
  return `Set-Location -LiteralPath ${psSingleQuote(cwdText)}; ${command}`;
}

function buildBashInitCwdCommand(cwd = "") {
  const cwdText = String(cwd ?? "").trim();
  return cwdText ? `cd ${shSingleQuote(cwdText)} && pwd` : "cd ~ && pwd";
}

function buildPowerShellInitCwdCommand(cwd = "") {
  const cwdText = String(cwd ?? "").trim();
  if (cwdText) {
    return `Set-Location -LiteralPath ${psSingleQuote(cwdText)}; (Get-Location).Path`;
  }
  return "Set-Location $HOME; (Get-Location).Path";
}

function buildPowerShellStdinOneShotCommand() {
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
    `__mcp_command=${shSingleQuote(command)}`,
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

function defaultEndRegex(marker) {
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

const PROFILE_PROTOCOLS = Object.freeze({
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

function normalizeSshHelperInput(input = {}) {
  const bag = typeof input === "string" ? { target: input } : input;
  if (!bag || typeof bag !== "object" || Array.isArray(bag)) {
    throw new Error("SSH profile helper expects a target string or options object");
  }
  const target = String(bag.target ?? bag.host ?? "").trim();
  if (!target) throw new Error("SSH profile helper requires target or host");
  if (bag.target != null && bag.host != null && String(bag.target).trim() !== String(bag.host).trim()) {
    throw new Error("SSH profile helper accepts target or host, not conflicting values for both");
  }
  const exe = String(bag.exe ?? bag.sshExe ?? "ssh").trim();
  if (!exe) throw new Error("SSH profile helper executable is empty");
  const scpExe = String(bag.scpExe ?? "scp").trim();
  if (!scpExe) throw new Error("SSH profile helper scp executable is empty");
  const args = [];
  const scpArgs = [];
  const addPair = (flag, value) => {
    if (value == null || String(value).trim() === "") return;
    args.push(flag, String(value));
  };
  const addScpPair = (flag, value) => {
    if (value == null || String(value).trim() === "") return;
    scpArgs.push(flag, String(value));
  };
  addPair("-F", bag.configFile);
  addPair("-p", bag.port);
  addPair("-i", bag.identityFile);
  addPair("-J", bag.proxyJump);
  addPair("-l", bag.user);
  addScpPair("-F", bag.configFile);
  addScpPair("-P", bag.port);
  addScpPair("-i", bag.identityFile);
  addScpPair("-J", bag.proxyJump);
  if (bag.sshArgs != null) {
    if (!Array.isArray(bag.sshArgs)) throw new Error("SSH profile helper sshArgs must be an array");
    const values = bag.sshArgs.map((value) => String(value));
    args.push(...values);
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      if (value === "-o" && values[index + 1] != null) {
        scpArgs.push(value, values[index + 1]);
        index += 1;
      } else if (value.startsWith("-o") && value.length > 2) {
        scpArgs.push(value);
      }
    }
  }
  if (bag.scpArgs != null) {
    if (!Array.isArray(bag.scpArgs)) throw new Error("SSH profile helper scpArgs must be an array");
    scpArgs.push(...bag.scpArgs.map((value) => String(value)));
  }
  const user = bag.user == null ? "" : String(bag.user).trim();
  const remoteTarget = user ? user + "@" + target : target;
  return Object.freeze({
    exe,
    args: Object.freeze(args),
    target,
    scpExe,
    scpArgs: Object.freeze(scpArgs),
    remoteTarget,
  });
}

function runSshTransferProcess(exe, args, { stdin = null } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(exe, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: process.env,
    });
    const stdout = [];
    const stderr = [];
    proc.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    proc.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    proc.stdin.on("error", () => {});
    proc.once("error", reject);
    proc.once("close", (status, signal) => {
      resolve({
        status: Number.isInteger(status) ? status : 1,
        signal: signal || null,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      });
    });
    if (stdin == null) proc.stdin.end();
    else proc.stdin.end(Buffer.from(stdin));
  });
}

function sshTransferError(label, result) {
  const detail = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim();
  return new Error(detail ? label + ": " + detail : label + ": process exited " + result.status);
}

async function withSshTransferTempDir(prefix, callback) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await callback(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function createSshScpFileOps(ssh, { shell, remoteExe }) {
  const isPowerShell = shell === "pwsh";
  const control = (source) => {
    const remoteArgs = isPowerShell
      ? [remoteExe, "-NoLogo", "-NoProfile", "-EncodedCommand", PROFILE_PROTOCOLS.pwsh.encodeCommand(source)]
      : [remoteExe, "-c", PROFILE_PROTOCOLS.bash.quote(source)];
    return runSshTransferProcess(ssh.exe, [...ssh.args, "-tt", ssh.target, ...remoteArgs]);
  };
  const removeSource = (filePath) => isPowerShell
    ? "$Path = " + PROFILE_PROTOCOLS.pwsh.quote(filePath) + "; if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force }"
    : "rm -f -- " + PROFILE_PROTOCOLS.bash.quote(filePath);
  const moveSource = (from, to) => isPowerShell
    ? "Move-Item -LiteralPath " + PROFILE_PROTOCOLS.pwsh.quote(from) + " -Destination " + PROFILE_PROTOCOLS.pwsh.quote(to) + " -Force"
    : "mv -f -- " + PROFILE_PROTOCOLS.bash.quote(from) + " " + PROFILE_PROTOCOLS.bash.quote(to);
  const raw = Object.freeze({
    async readBytes(filePath, { missingOk = false } = {}) {
      const remotePath = String(filePath);
      return withSshTransferTempDir("host-ssh-read-", async (dir) => {
        const localPath = path.join(dir, "payload.bin");
        const remoteSpec = ssh.remoteTarget + ":" + remotePath;
        const result = await runSshTransferProcess(ssh.scpExe, [...ssh.scpArgs, "-q", remoteSpec, localPath]);
        if (result.status !== 0) {
          const detail = result.stderr.toString("utf8") + "\n" + result.stdout.toString("utf8");
          if (missingOk && /no such file|not found|does not exist/i.test(detail)) return null;
          throw sshTransferError("SSH read failed for " + remotePath, result);
        }
        return fs.promises.readFile(localPath);
      });
    },
    async writeBytes(filePath, value) {
      const remotePath = String(filePath);
      const remoteTemp = remotePath + ".host-write-" + crypto.randomBytes(8).toString("hex");
      await withSshTransferTempDir("host-ssh-write-", async (dir) => {
        const localPath = path.join(dir, "payload.bin");
        await fs.promises.writeFile(localPath, Buffer.from(value));
        const remoteSpec = ssh.remoteTarget + ":" + remoteTemp;
        const copied = await runSshTransferProcess(ssh.scpExe, [...ssh.scpArgs, "-q", localPath, remoteSpec]);
        if (copied.status !== 0) {
          await control(removeSource(remoteTemp)).catch(() => {});
          throw sshTransferError("SSH write failed for " + remotePath, copied);
        }
        const moved = await control(moveSource(remoteTemp, remotePath));
        if (moved.status !== 0) {
          await control(removeSource(remoteTemp)).catch(() => {});
          throw sshTransferError("SSH write rename failed for " + remotePath, moved);
        }
      });
    },
    async remove(filePath) {
      const remotePath = String(filePath);
      const result = await control(removeSource(remotePath));
      if (result.status !== 0) throw sshTransferError("SSH remove failed for " + remotePath, result);
    },
  });
  return createHostLinkFileOps({ shell: isPowerShell ? "pwsh" : "sh", fileOps: raw });
}

function createSshBashProfile(input = {}) {
  const ssh = normalizeSshHelperInput(input);
  const bashExe = typeof input === "object" && input !== null && !Array.isArray(input)
    ? String(input.bashExe ?? "bash").trim()
    : "bash";
  if (!bashExe) throw new Error("SSH Bash helper bashExe is empty");
  const protocol = PROFILE_PROTOCOLS.bash;
  return {
    description: `SSH Bash via ${ssh.target}`,
    fileOps: createSshScpFileOps(ssh, { shell: "sh", remoteExe: bashExe }),
    oneShot(command, context) {
      return {
        exe: ssh.exe,
        args: [...ssh.args, "-T", ssh.target, bashExe, "-s"],
        stdin: protocol.wrap(command, context.cwd),
      };
    },
    console: {
      ...protocol,
      spawn() {
        return [ssh.exe, ...ssh.args, "-T", ssh.target, bashExe, "--login"];
      },
    },
  };
}

function createSshPowerShellProfile(input = {}) {
  const ssh = normalizeSshHelperInput(input);
  const pwshExe = typeof input === "object" && input !== null && !Array.isArray(input)
    ? String(input.pwshExe ?? "pwsh").trim()
    : "pwsh";
  if (!pwshExe) throw new Error("SSH PowerShell helper pwshExe is empty");
  const protocol = PROFILE_PROTOCOLS.pwsh;
  const stdinOneShotEncoded = protocol.encodeCommand(buildPowerShellStdinOneShotCommand());
  return {
    description: `SSH PowerShell via ${ssh.target}`,
    fileOps: createSshScpFileOps(ssh, { shell: "pwsh", remoteExe: pwshExe }),
    oneShot(command, context) {
      return {
        exe: ssh.exe,
        args: [...ssh.args, "-T", ssh.target, pwshExe, "-NoLogo", "-NoProfile", "-EncodedCommand", stdinOneShotEncoded],
        stdin: protocol.wrap(command, context.cwd),
      };
    },
    console: {
      ...protocol,
      spawn() {
        return [
          ssh.exe,
          ...ssh.args,
          "-T",
          ssh.target,
          pwshExe,
          "-NoLogo",
          "-NoProfile",
          "-EncodedCommand",
          protocol.hostCommandEncoded,
        ];
      },
    },
  };
}

const PROFILE_HELPERS = Object.freeze({
  ssh: Object.freeze({
    bash: createSshBashProfile,
    pwsh: createSshPowerShellProfile,
  }),
});

const HOST_PROFILES_DOC_PATH = new URL("../skills/host-profiles.md", import.meta.url);

const PROCESS_OPTIONS = Object.freeze({
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

function normalizeProfileProcessSpec(input, label) {
  let exe;
  let args;
  let env;
  let cwd;
  let stdin;
  if (Array.isArray(input)) {
    if (!input.length) throw new Error(`${label} returned an empty process argv`);
    [exe, ...args] = input;
  } else if (input && typeof input === "object") {
    exe = input.exe ?? input.command;
    args = input.args ?? [];
    env = input.env;
    cwd = input.cwd;
    stdin = input.stdin;
  } else {
    throw new Error(`${label} must return [exe, ...args] or { exe, args?, env?, cwd?, stdin? }`);
  }
  exe = String(exe ?? "").trim();
  if (!exe) throw new Error(`${label} returned an empty executable`);
  if (!Array.isArray(args)) throw new Error(`${label} args must be an array`);
  const normalizedArgs = args.map((value) => String(value));
  let normalizedEnv = process.env;
  if (env != null) {
    if (!env || typeof env !== "object" || Array.isArray(env)) throw new Error(`${label} env must be an object`);
    normalizedEnv = { ...process.env };
    for (const [key, value] of Object.entries(env)) {
      if (value == null) delete normalizedEnv[key];
      else normalizedEnv[key] = String(value);
    }
  }
  return {
    exe,
    args: normalizedArgs,
    env: normalizedEnv,
    cwd: cwd == null || String(cwd).trim() === "" ? undefined : String(cwd),
    stdin: stdin == null ? null : String(stdin),
  };
}

function spawnProfileProcess(input, label, { persistent = false } = {}) {
  const spec = normalizeProfileProcessSpec(input, label);
  if (persistent && spec.stdin != null) {
    throw new Error(`${label} persistent process must leave stdin open; remove stdin from its process spec`);
  }
  const proc = spawn(spec.exe, spec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: spec.env,
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
  });
  if (!persistent) {
    proc.stdin.on("error", () => {});
    if (spec.stdin == null) proc.stdin.end();
    else proc.stdin.end(spec.stdin);
  }
  return proc;
}

function profileContext(profile, mode) {
  return Object.freeze({ on: profile.on, profile: profile.profile || profile.on, cwd: profile.cwd || "", mode });
}

function normalizeDynamicProfile(name, input) {
  const on = String(name ?? "").trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(on)) {
    throw new Error(`profile name must be lowercase letters, digits, and hyphen; got ${JSON.stringify(name)}`);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`profile ${JSON.stringify(on)} requires an adapter object`);
  }
  const oneShot = input.oneShot;
  if (oneShot != null && typeof oneShot !== "function") {
    throw new Error(`profile ${JSON.stringify(on)} oneShot must be a function`);
  }
  const execute = input.execute;
  if (execute != null && typeof execute !== "function") {
    throw new Error(`profile ${JSON.stringify(on)} execute must be a function`);
  }
  let consoleAdapter = null;
  if (input.console != null) {
    if (!input.console || typeof input.console !== "object" || Array.isArray(input.console)) {
      throw new Error(`profile ${JSON.stringify(on)} console must be an object`);
    }
    const { spawn: spawnConsole, init, frame, end } = input.console;
    if (typeof spawnConsole !== "function") throw new Error(`profile ${JSON.stringify(on)} console.spawn must be a function`);
    if (typeof frame !== "function") throw new Error(`profile ${JSON.stringify(on)} console.frame must be a function`);
    if (init != null && typeof init !== "function") throw new Error(`profile ${JSON.stringify(on)} console.init must be a function`);
    if (end != null && typeof end !== "function") throw new Error(`profile ${JSON.stringify(on)} console.end must be a function`);
    consoleAdapter = Object.freeze({ spawn: spawnConsole, init: init || null, frame, end: end || defaultEndRegex });
  }
  let fileOps = null;
  if (input.fileOps != null) {
    if (!input.fileOps || typeof input.fileOps !== "object" || Array.isArray(input.fileOps)) {
      throw new Error(`profile ${JSON.stringify(on)} fileOps must be an object`);
    }
    const required = ["read", "readBytes", "write", "writeBytes", "patch"];
    for (const method of required) {
      if (typeof input.fileOps[method] !== "function") {
        throw new Error(`profile ${JSON.stringify(on)} fileOps.${method} must be a function`);
      }
    }
    fileOps = Object.freeze(Object.fromEntries(required.map((method) => [method, input.fileOps[method].bind(input.fileOps)])));
  }
  if (typeof oneShot !== "function" && typeof execute !== "function" && !consoleAdapter && !fileOps) {
    throw new Error(`profile ${JSON.stringify(on)} must provide oneShot, execute, console, and/or fileOps`);
  }
  const description = input.description == null ? "" : String(input.description);
  const capabilities = Object.freeze([
    ...(typeof oneShot === "function" || typeof execute === "function" ? ["run"] : []),
    ...(consoleAdapter || typeof execute === "function" ? ["console"] : []),
    ...(fileOps ? ["read", "readBytes", "write", "writeBytes", "patch"] : []),
  ]);
  return Object.freeze({
    on,
    profile: on,
    runtime: "dynamic-profile",
    description,
    capabilities,
    adapter: Object.freeze({ oneShot: oneShot || null, execute: execute || null, console: consoleAdapter }),
    fileOps,
  });
}

export function attachConnectedProfile(name, adapter, metadata = {}) {
  const profile = normalizeDynamicProfile(name, adapter);
  if (listHostEnvironments().some((item) => item.on === profile.on)) {
    throw new Error(`profile ${JSON.stringify(profile.on)} is built in and cannot be replaced by HostLink`);
  }
  for (const slot of namespaces.values()) {
    if (slot.profiles?.has(profile.on)) {
      throw new Error(`profile ${JSON.stringify(profile.on)} is already registered by a Host flow`);
    }
  }
  const fileOps = metadata.fileOps && typeof metadata.fileOps === "object" ? metadata.fileOps : null;
  const providesFiles = Boolean(fileOps) || metadata.files === true || (metadata.files == null && String(metadata.shell || "").trim() !== "");
  const connected = Object.freeze({
    ...profile,
    capabilities: Object.freeze([
      ...profile.capabilities,
      ...(fileOps ? ["read", "readBytes", "write", "writeBytes", "patch"] : providesFiles ? ["write", "patch"] : []),
    ]),
    connected: true,
    connectionId: String(metadata.connectionId || ""),
    shell: String(metadata.shell || ""),
    language: String(metadata.language || ""),
    kind: String(metadata.kind || "execution"),
    fileOps,
    description: metadata.description == null ? profile.description : String(metadata.description),
  });
  connectedProfiles.set(profile.on, connected);
  return {
    on: connected.on,
    connected: true,
    description: connected.description,
    capabilities: [...connected.capabilities],
    shell: connected.shell,
    language: connected.language,
    kind: connected.kind,
  };
}

export function detachConnectedProfile(name, connectionId = "") {
  const on = String(name ?? "").trim().toLowerCase();
  const current = connectedProfiles.get(on);
  if (!current) return { on, removed: false };
  const expected = String(connectionId || "");
  if (expected && current.connectionId !== expected) return { on, removed: false };
  connectedProfiles.delete(on);
  connectedProfileHelperInjections.delete(connectedHelperInjectionKey(current));
  return { on, removed: true };
}

export function listConnectedProfiles() {
  return [...connectedProfiles.values()].map(connectedProfileInfo);
}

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
  const proc = spawn(profile.exe, ["--login", "-s"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, AGENT_HARNESS: "host" },
  });
  // Git for Windows truncates a sufficiently large `bash -c <command>` argv
  // near 8 KiB while still allowing bash to exit successfully (for example,
  // with an unterminated heredoc warning). Raw bang cells are specifically
  // meant to preserve large literal shell payloads, so feed the one-shot
  // script through stdin instead of the Windows process command line.
  proc.stdin.on("error", () => {});
  proc.stdin.end(command);
  return proc;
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
  "windows-pwsh-admin": Object.freeze({
    wrapCommandWithCwd: wrapPowerShellCommandWithCwd,
    buildInitCwdCommand: buildPowerShellInitCwdCommand,
    buildRunScript: buildPowerShellRunScript,
    spawnPersistent: (profile) => spawnElevatedPowerShellHost(
      profile.exe,
      encodePowerShellCommand(buildWindowsPowerShellHostCommand()),
    ),
    spawnOneShot() {
      throw new Error('profile "windows-pwsh-admin" is console-only; use host.open({ on: "windows-pwsh-admin" }) and reuse that console');
    },
  }),
  "wsl-bash": Object.freeze({
    wrapCommandWithCwd: wrapBashCommandWithCwd,
    buildInitCwdCommand: buildBashInitCwdCommand,
    buildRunScript: buildBashRunScript,
    spawnPersistent: spawnWslBashHost,
    spawnOneShot: spawnWslBashOneShot,
  }),
});

function adapterStrategy(profile) {
  const adapter = profile.adapter;
  return {
    wrapCommandWithCwd(command) {
      return command;
    },
    buildInitCwdCommand(cwd, runtimeProfile) {
      const init = adapter.console?.init;
      return init ? init(String(cwd ?? ""), profileContext(runtimeProfile, "console-init")) : null;
    },
    buildRunScript(command, marker, runtimeProfile) {
      if (!adapter.console) throw new Error(`profile ${JSON.stringify(profile.on)} does not provide console`);
      const framed = adapter.console.frame(String(command), String(marker), profileContext(runtimeProfile, "console-run"));
      if (framed == null || String(framed) === "") {
        throw new Error(`profile ${JSON.stringify(profile.on)} console.frame returned an empty payload`);
      }
      return String(framed);
    },
    endRegex(marker, runtimeProfile) {
      if (!adapter.console) throw new Error(`profile ${JSON.stringify(profile.on)} does not provide console`);
      const value = adapter.console.end(String(marker), profileContext(runtimeProfile, "console-end"));
      if (value instanceof RegExp || Object.prototype.toString.call(value) === "[object RegExp]") {
        return new RegExp(value.source, value.flags);
      }
      if (typeof value === "string" && value) return new RegExp(value);
      throw new Error(`profile ${JSON.stringify(profile.on)} console.end must return RegExp or regex source`);
    },
    spawnPersistent(runtimeProfile) {
      if (!adapter.console) throw new Error(`profile ${JSON.stringify(profile.on)} does not provide console`);
      return spawnProfileProcess(
        adapter.console.spawn(profileContext(runtimeProfile, "console-spawn")),
        `profile ${JSON.stringify(profile.on)} console.spawn`,
        { persistent: true },
      );
    },
    spawnOneShot(runtimeProfile, command) {
      if (!adapter.oneShot) throw new Error(`profile ${JSON.stringify(profile.on)} does not provide run`);
      return spawnProfileProcess(
        adapter.oneShot(String(command), profileContext(runtimeProfile, "run")),
        `profile ${JSON.stringify(profile.on)} oneShot`,
      );
    },
  };
}

function localStrategy(target) {
  const strategy = RUNTIME_PROFILE_STRATEGIES[target?.runtime];
  if (!strategy) throw new Error(`profile ${JSON.stringify(target?.on || "")} has no runtime strategy`);
  return { ...strategy, endRegex: defaultEndRegex };
}

// Run one spawned process to completion, keeping tails of its output.
function runSpawnedLine(spawnProcess, { timeoutMs, maxOutputChars } = {}, id = "run") {
  const startedAt = Date.now();
  const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);
  const outputLimit = normalizeOutputChars(maxOutputChars);
  const stdout = createTailBuffer(outputLimit);
  const stderr = createTailBuffer(outputLimit);
  const record = (exitCode, error = null) => ({
    id,
    stdout: stdout.text,
    stderr: stderr.text,
    exitCode,
    error,
    durationMs: Date.now() - startedAt,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
  });
  let proc;
  try {
    proc = spawnProcess();
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
  } catch (error) {
    return Promise.resolve(record(null, error));
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      proc.stdout.off("data", onStdout);
      proc.stderr.off("data", onStderr);
    };
    const finish = (exitCode, error = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(record(exitCode, error));
    };
    const fail = (error) => {
      if (settled) return;
      try {
        proc.kill();
      } catch {
        // Preserve the original execution error.
      }
      finish(null, error);
    };
    const onStdout = (chunk) => {
      try {
        stdout.append(chunk);
      } catch (error) {
        fail(error);
      }
    };
    const onStderr = (chunk) => {
      try {
        stderr.append(chunk);
      } catch (error) {
        fail(error);
      }
    };
    const onError = (error) => fail(error);
    const onClose = (code) => finish(Number.isInteger(code) ? code : null);

    proc.stdout.on("data", onStdout);
    proc.stderr.on("data", onStderr);
    proc.stdin?.once("error", onError);
    proc.once("error", onError);
    proc.once("close", onClose);
    timer = setTimeout(() => fail(commandTimeoutError(effectiveTimeoutMs)), effectiveTimeoutMs);
  });
}

function failedRunRecord(id, error) {
  return {
    id,
    stdout: "",
    stderr: "",
    exitCode: null,
    error,
    durationMs: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

const LOCAL_PUBLIC_CAPABILITIES = Object.freeze(["run", "console", "files", "workspace"]);
const ADMIN_PROFILE = "windows-pwsh-admin";

function localProfileInfo(item) {
  return {
    ...item,
    dynamic: false,
    capabilities: item.on === ADMIN_PROFILE ? ["console"] : [...LOCAL_PUBLIC_CAPABILITIES],
  };
}

// Built-in Windows and WSL shells. windows-pwsh-admin is console-only, runs
// commands only from raw bang cells, and keeps one console per flow so a
// pending UAC prompt can be reclaimed.
function localProfileDriver(on) {
  const admin = on === ADMIN_PROFILE;
  return Object.freeze({
    on,
    get info() {
      const item = listHostEnvironments().find((row) => row.on === on);
      return item ? localProfileInfo(item) : null;
    },
    capabilities: new Set(admin ? ["console", "files", "workspace"] : LOCAL_PUBLIC_CAPABILITIES),
    rawBangOnly: admin,
    consoleScope: admin ? "flow" : "call",
    bind(bag) {
      return { ...resolveHostEnvironment(bag), cwd: String(bag.cwd ?? "").trim() };
    },
    run(target, line, opts = {}, id = "run") {
      const strategy = localStrategy(target);
      return runSpawnedLine(() => strategy.spawnOneShot(target, strategy.wrapCommandWithCwd(line, target.cwd)), opts, id);
    },
    open(id, target) {
      return new HostShellSession({ id, ...target }, localStrategy(target));
    },
    files() {
      return null;
    },
  });
}

const ADAPTER_CALL_FIELDS = new Set(["on", "cwd", "timeoutMs", "maxOutputChars"]);

function bindAdapterProfile(profile, bag) {
  for (const field of Object.keys(bag)) {
    if (!ADAPTER_CALL_FIELDS.has(field)) {
      throw new Error(`profile ${JSON.stringify(profile.on)} locks ${field}; change the registered profile instead.`);
    }
  }
  return { ...profile, cwd: String(bag.cwd ?? "").trim() };
}

// A registered adapter: an interactive `execute` world, or spawned `oneShot`
// and `console` processes, plus optional `fileOps`.
function adapterProfileDriver(profile, { resolveCurrent = (target) => target } = {}) {
  const on = profile.on;
  const strategy = adapterStrategy(profile);
  const interactive = typeof profile.adapter?.execute === "function";
  return Object.freeze({
    on,
    info: { on, dynamic: true, description: profile.description, capabilities: [...profile.capabilities] },
    capabilities: new Set(profile.capabilities),
    rawBangOnly: false,
    consoleScope: "call",
    bind(bag) {
      return bindAdapterProfile(profile, bag);
    },
    run(target, line, opts = {}, id = "run") {
      if (interactive) return executeDirectProfile(target, line, opts, id);
      return runSpawnedLine(() => strategy.spawnOneShot(target, strategy.wrapCommandWithCwd(line, target.cwd)), opts, id);
    },
    open(id, target) {
      if (interactive) {
        return new HostDirectSession({ id, ...target }, (line, opts, sessionId) =>
          executeDirectProfile(resolveCurrent(target), line, opts, sessionId));
      }
      return new HostShellSession({ id, ...target }, strategy);
    },
    files() {
      return profile.fileOps || null;
    },
    ...(interactive
      ? {
          inject(options) {
            return injectCachedProfileHelper(
              on,
              options,
              (source) => executeDirectProfileRaw(profile, source, {}, `profile-helper:${on}`),
            );
          },
        }
      : {}),
  });
}

function connectedProfileInfo(profile) {
  return {
    on: profile.on,
    dynamic: false,
    connected: true,
    description: profile.description,
    capabilities: [...profile.capabilities],
    shell: profile.shell,
    language: profile.language,
    kind: profile.kind,
  };
}

// An open console on a HostLink profile always talks to the connection that
// currently owns the name, so a reconnect does not strand it.
function currentConnectedTarget(target) {
  const current = connectedProfiles.get(target.on);
  if (!current) throw new Error(`connected profile ${JSON.stringify(target.on)} is currently offline.`);
  if (!current.adapter?.execute) {
    throw new Error(`connected profile ${JSON.stringify(target.on)} no longer exposes interactive execution.`);
  }
  return { ...current, cwd: target.cwd || "" };
}

// A HostLink machine: an adapter whose files may be served over its own shell.
function connectedProfileDriver(profile) {
  const base = adapterProfileDriver(profile, { resolveCurrent: currentConnectedTarget });
  return Object.freeze({
    ...base,
    info: connectedProfileInfo(profile),
    files({ execute } = {}) {
      if (!base.capabilities.has("write") || !base.capabilities.has("patch")) return null;
      return createHostLinkFileOps({ shell: profile.shell, fileOps: profile.fileOps, execute });
    },
    ...(base.inject
      ? {
          async inject(options) {
            const injected = await base.inject(options);
            connectedProfileHelperInjections.set(connectedHelperInjectionKey(profile), Promise.resolve(injected));
            return injected;
          },
        }
      : {}),
  });
}

function truncateText(value, maxChars = HOST_MAX_OUTPUT_CHARS) {
  const text = String(value);
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(Math.max(0, text.length - maxChars)), truncated: true };
}

function normalizeOutputChars(maxChars) {
  const value = Number(maxChars ?? HOST_MAX_OUTPUT_CHARS);
  if (!Number.isFinite(value) || value <= 0) return HOST_MAX_OUTPUT_CHARS;
  return Math.max(1, Math.floor(value));
}

function createTailBuffer(maxChars = HOST_MAX_OUTPUT_CHARS) {
  const limit = normalizeOutputChars(maxChars);
  let text = "";
  let truncated = false;
  return {
    get text() {
      return text;
    },
    get truncated() {
      return truncated;
    },
    append(value) {
      const chunk = String(value ?? "");
      if (!chunk) return;
      if (chunk.length >= limit) {
        truncated ||= text.length > 0 || chunk.length > limit;
        text = chunk.slice(chunk.length - limit);
        return;
      }
      const overflow = text.length + chunk.length - limit;
      if (overflow > 0) {
        text = text.slice(overflow);
        truncated = true;
      }
      text += chunk;
    },
  };
}

function commandTimeoutError(timeoutMs) {
  const error = new Error(`Command timed out after ${timeoutMs}ms`);
  error.name = "TimeoutError";
  error.code = "HOST_COMMAND_TIMEOUT";
  error.timeoutMs = timeoutMs;
  return error;
}

function consoleExitError(reason) {
  const error = new Error(`Host console closed before the command completed: ${reason}`);
  error.code = "HOST_CONSOLE_CLOSED";
  return error;
}

function publicJsError(value) {
  if (value == null) return null;
  const source = value && (typeof value === "object" || typeof value === "function") ? value : new Error(String(value));
  const error = {
    name: String(source.name || "Error"),
    message: String(source.message ?? value),
  };
  for (const field of ["code", "errno", "syscall", "path", "address", "port", "timeoutMs"]) {
    const item = source[field];
    if (item == null || (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean")) continue;
    error[field] = item;
  }
  if (source.stack) error.stack = truncateText(String(source.stack), HOST_MAX_OUTPUT_CHARS).text;
  return error;
}

function normalizeTimeoutMs(timeoutMs) {
  const value = Number(timeoutMs ?? HOST_COMMAND_TIMEOUT_MS);
  if (!Number.isFinite(value) || value <= 0) return HOST_COMMAND_TIMEOUT_MS;
  return Math.min(Math.floor(value), HOST_MAX_COMMAND_TIMEOUT_MS);
}

function shellParseBangHint(result, { rawBang = false } = {}) {
  if (rawBang || result?.error || result?.exitCode === 0 || result?.exitCode == null) return null;
  const text = `${result?.stderr ?? ""}\n${result?.stdout ?? ""}`;
  if (
    !/(?:unexpected EOF while looking for matching|unexpected end of file|syntax error near unexpected token|unmatched (?:quote|['"`])|ParserError|The string is missing the terminator|Unexpected token .* in expression or statement|IncompleteParseException)/i.test(
      text,
    )
  ) {
    return null;
  }
  return RAW_BANG_RUN_HINT;
}

function publicRunResult(result, env = {}, diagnostics = {}) {
  const helperHint = result?.error?.code === "PROFILE_HELPER_AUTO_INJECT" ? result.error.hint : null;
  const hint = helperHint || shellParseBangHint(result, diagnostics);
  return {
    id: result.id,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status: result.exitCode,
    error: publicJsError(result.error),
    durationMs: result.durationMs,
    stdoutTruncated: Boolean(result.stdoutTruncated),
    stderrTruncated: Boolean(result.stderrTruncated),
    ...(Object.prototype.hasOwnProperty.call(result, "value") ? { value: result.value } : {}),
    ...(env.on ? { on: env.on, profile: env.profile || env.on, via: env.via } : {}),
    ...(hint ? { hint } : {}),
  };
}

async function executeDirectProfileRaw(profile, line, { timeoutMs, maxOutputChars } = {}, id = "run") {
  const command = String(line ?? "");
  if (!command) throw new Error("host.run requires a non-empty line.");
  const startedAt = Date.now();
  const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);
  const outputLimit = normalizeOutputChars(maxOutputChars);
  let timer;
  try {
    const payload = await Promise.race([
      Promise.resolve().then(() => profile.adapter.execute(command, {
        on: profile.on,
        profile: profile.profile || profile.on,
        cwd: profile.cwd || "",
        timeoutMs: effectiveTimeoutMs,
      })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(commandTimeoutError(effectiveTimeoutMs)), effectiveTimeoutMs);
      }),
    ]);
    const body = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { value: payload };
    const stdout = truncateText(String(body.stdout ?? ""), outputLimit);
    const stderr = truncateText(String(body.stderr ?? ""), outputLimit);
    const status = Number(body.status ?? body.exitCode ?? (body.error ? 1 : 0));
    return {
      id,
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: Number.isFinite(status) ? status : null,
      error: body.error ?? null,
      durationMs: Date.now() - startedAt,
      stdoutTruncated: Boolean(body.stdoutTruncated || stdout.truncated),
      stderrTruncated: Boolean(body.stderrTruncated || stderr.truncated),
      ...(Object.prototype.hasOwnProperty.call(body, "value") ? { value: body.value } : {}),
    };
  } catch (error) {
    return {
      id,
      stdout: "",
      stderr: "",
      exitCode: null,
      error,
      durationMs: Date.now() - startedAt,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  } finally {
    clearTimeout(timer);
  }
}


function connectedHelperInjectionKey(profile) {
  return `${profile.on}::${profile.connectionId || "connected"}`;
}

async function ensureConnectedProfileHelper(profile) {
  if (!profile?.connected || profile.kind !== "interactive" || typeof profile.adapter?.execute !== "function") return null;
  if (!cachedProfileHelperExists(profile.on)) return null;
  const key = connectedHelperInjectionKey(profile);
  const existing = connectedProfileHelperInjections.get(key);
  if (existing) return existing;
  const pending = injectCachedProfileHelper(
    profile.on,
    {},
    (source) => executeDirectProfileRaw(profile, source, {}, `profile-helper:${profile.on}`),
  ).catch((cause) => {
    connectedProfileHelperInjections.delete(key);
    throw profileHelperRepairError(profile.on, {}, cause);
  });
  connectedProfileHelperInjections.set(key, pending);
  return pending;
}

async function executeDirectProfile(profile, line, opts = {}, id = "run") {
  const startedAt = Date.now();
  try {
    await ensureConnectedProfileHelper(profile);
  } catch (error) {
    return {
      id,
      stdout: "",
      stderr: "",
      exitCode: null,
      error,
      durationMs: Date.now() - startedAt,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  }
  const result = await executeDirectProfileRaw(profile, line, opts, id);
  result.durationMs = Date.now() - startedAt;
  return result;
}

// Keep a console's accumulated output bounded, remembering that it was clipped.
function appendSessionOutput(session, text) {
  const chunk = String(text ?? "");
  if (!chunk) return;
  session.outputLog += chunk;
  if (session.outputLog.length > HOST_MAX_OUTPUT_CHARS) {
    session.outputLog = session.outputLog.slice(session.outputLog.length - HOST_MAX_OUTPUT_CHARS);
    session.outputTruncated = true;
  }
}

class HostShellSession {
  constructor({ id, cwd = "", ...profile }, strategy) {
    const runtimeProfile = { ...profile, cwd };
    this.id = String(id);
    this.on = profile.on;
    this.profile = profile.profile;
    this.via = profile.via;
    this.shell = profile.shell;
    this.exe = profile.exe || "";
    this.distro = profile.distro;
    this.user = profile.user;
    this.runtimeProfile = runtimeProfile;
    this.strategy = strategy;
    this.startedAt = new Date();
    this.lastUsedAt = this.startedAt;
    this.closed = false;
    this.closeReason = "";
    this.queue = Promise.resolve();
    this.proc = this.strategy.spawnPersistent(runtimeProfile);
    this.currentRun = null;
    this.lastResult = null;
    this.outputLog = "";
    this.outputTruncated = false;
    this.readyPending = true;

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      try {
        this.handleStdout(chunk);
      } catch (error) {
        this.handleCallbackError(error);
      }
    });
    this.proc.stderr.on("data", (chunk) => {
      try {
        this.handleStderr(chunk);
      } catch (error) {
        this.handleCallbackError(error);
      }
    });
    this.proc.stdin.on("error", (error) => this.handleCallbackError(error));
    this.proc.on("error", (error) => this.handleExit(`spawn error: ${error.message}`, error));
    this.proc.on("exit", (code, signal) =>
      this.handleExit(`exit code=${code ?? ""} signal=${signal ?? ""}`.trim()),
    );

    const initCommand = this.strategy.buildInitCwdCommand(cwd, runtimeProfile);
    const startInit = () => initCommand
      ? this.runNow(initCommand, { timeoutMs: 10_000, maxOutputChars: 2000 })
      : Promise.resolve({ id: this.id, stdout: "", stderr: "", exitCode: 0, error: null, durationMs: 0 });
    const startup = this.proc.ready ? Promise.resolve(this.proc.ready).then(startInit) : startInit();
    this.ready = Promise.resolve(startup).then(
      (result) => { this.readyPending = false; return result; },
      (error) => { this.readyPending = false; throw error; },
    );
  }

  get waitingForUac() {
    return Boolean(this.proc?.waitingForUac);
  }

  appendOutput(text) {
    appendSessionOutput(this, text);
  }

  handleStdout(chunk) {
    if (!this.currentRun) {
      this.appendOutput(chunk);
      return;
    }
    this.currentRun.stdout.append(chunk);
    this.tryCompleteCurrentRun();
  }

  handleStderr(chunk) {
    if (!this.currentRun) {
      this.appendOutput(chunk);
      return;
    }
    this.currentRun.stderr.append(chunk);
  }

  finishRun(run, result) {
    if (run.settled) return;
    run.settled = true;
    if (this.currentRun === run) this.currentRun = null;
    clearTimeout(run.timer);
    const maxOutputChars = run.maxOutputChars;
    const stdout = truncateText(result.stdout, maxOutputChars);
    const stderr = truncateText(result.stderr, maxOutputChars);
    const finalResult = {
      ...result,
      error: result.error ?? null,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutTruncated: Boolean(result.stdoutTruncated || stdout.truncated),
      stderrTruncated: Boolean(result.stderrTruncated || stderr.truncated),
    };
    this.lastResult = finalResult;
    this.appendOutput(finalResult.stdout);
    this.appendOutput(finalResult.stderr);
    run.resolve(finalResult);
  }

  handleCallbackError(error) {
    if (this.closed && !this.currentRun) return;
    const run = this.currentRun;
    if (run) {
      this.finishRun(run, {
        id: this.id,
        stdout: run.stdout.text,
        stderr: run.stderr.text,
        exitCode: null,
        error,
        durationMs: Date.now() - run.startedAt,
        stdoutTruncated: run.stdout.truncated,
        stderrTruncated: run.stderr.truncated,
      });
    } else {
      this.lastResult = {
        id: this.id,
        stdout: "",
        stderr: "",
        exitCode: null,
        error,
        durationMs: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    }
    void this.close(`console callback failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  handleExit(reason, error = null) {
    this.closed = true;
    this.closeReason ||= reason;
    if (this.currentRun) {
      const run = this.currentRun;
      this.finishRun(run, {
        id: this.id,
        stdout: run.stdout.text,
        stderr: run.stderr.text,
        exitCode: null,
        error: error || consoleExitError(reason),
        durationMs: Date.now() - run.startedAt,
        stdoutTruncated: run.stdout.truncated,
        stderrTruncated: run.stderr.truncated,
      });
    }
  }

  tryCompleteCurrentRun() {
    const run = this.currentRun;
    if (!run) return;
    const match = run.stdout.text.match(run.endRegex);
    if (!match) return;

    const stdout = run.stdout.text.slice(0, match.index).replace(/\r\n/g, "\n");
    const stderr = run.stderr.text.replace(/\r\n/g, "\n");
    const exitCode = Number(match[1]);
    this.lastUsedAt = new Date();
    this.finishRun(run, {
      id: this.id,
      stdout,
      stderr,
      exitCode: Number.isFinite(exitCode) ? exitCode : null,
      error: null,
      durationMs: Date.now() - run.startedAt,
      stdoutTruncated: run.stdout.truncated,
      stderrTruncated: run.stderr.truncated,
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
    const outputLimit = normalizeOutputChars(maxOutputChars);
    const script = this.strategy.buildRunScript(command, marker, this.runtimeProfile);

    return new Promise((resolve) => {
      const run = {
        stdout: createTailBuffer(Math.max(outputLimit, 512)),
        stderr: createTailBuffer(outputLimit),
        endRegex: this.strategy.endRegex(marker, this.runtimeProfile),
        startedAt,
        maxOutputChars: outputLimit,
        resolve,
        settled: false,
        timer: setTimeout(() => {
          if (this.currentRun !== run) return;
          this.finishRun(run, {
            id: this.id,
            stdout: run.stdout.text,
            stderr: run.stderr.text,
            exitCode: null,
            error: commandTimeoutError(effectiveTimeoutMs),
            durationMs: Date.now() - startedAt,
            stdoutTruncated: run.stdout.truncated,
            stderrTruncated: run.stderr.truncated,
          });
          void this.close(`line timed out after ${effectiveTimeoutMs}ms`);
        }, effectiveTimeoutMs),
      };

      this.currentRun = run;
      try {
        this.proc.stdin.write(`${script}\n`);
      } catch (error) {
        this.handleCallbackError(error);
      }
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
      busy: Boolean(this.currentRun),
      waitingForUac: this.waitingForUac,
      closeReason: this.closeReason,
    };
  }
}

// A console over an interactive execution world: each line is one execute call.
class HostDirectSession {
  constructor({ id, cwd = "", ...profile }, execute) {
    this.execute = execute;
    this.id = String(id);
    this.on = profile.on;
    this.profile = profile.profile;
    this.via = profile.via;
    this.shell = profile.shell;
    this.distro = profile.distro;
    this.user = profile.user;
    this.runtimeProfile = { ...profile, cwd };
    this.startedAt = new Date();
    this.lastUsedAt = this.startedAt;
    this.closed = false;
    this.closeReason = "";
    this.queue = Promise.resolve();
    this.lastResult = null;
    this.outputLog = "";
    this.outputTruncated = false;
    this.readyPending = false;
    this.ready = Promise.resolve();
  }

  get waitingForUac() { return false; }

  appendOutput(text) {
    appendSessionOutput(this, text);
  }

  async run(line, opts = {}) {
    const next = this.queue.then(async () => {
      if (this.closed) throw new Error(`host session ${this.id} is closed${this.closeReason ? `: ${this.closeReason}` : ""}.`);
      const result = await this.execute(line, opts, this.id);
      this.lastUsedAt = new Date();
      this.lastResult = result;
      this.appendOutput(result.stdout);
      this.appendOutput(result.stderr);
      return result;
    });
    this.queue = next.catch(() => {});
    return next;
  }

  async close(reason = "closed by request") {
    this.closed = true;
    this.closeReason = reason;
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
      busy: false,
      waitingForUac: false,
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
    get lastResult() {
      return session.lastResult ? publicRunResult(session.lastResult, session) : null;
    },
    get waitingForUac() {
      return session.waitingForUac;
    },
    read() {
      const text = session.outputLog;
      const truncated = Boolean(session.outputTruncated);
      session.outputLog = "";
      session.outputTruncated = false;
      return { text, truncated };
    },
    run: async (line, opts = {}) => {
      const rawBang = Boolean(opts?.[RAW_BANG_RUN]);
      if (session.rawBangOnly && !rawBang) {
        throw new Error(ADMIN_PWSH_BANG_HINT);
      }
      return publicRunResult(await session.run(line, opts), session, { rawBang });
    },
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

function flowScopedConsoleId(flowId) {
  return `a${flowId}`;
}

function waitingForUacSession(flowId) {
  const session = sessions.get(flowScopedConsoleId(flowId));
  return session && !session.closed && session.waitingForUac ? session : null;
}

function ensureNamespace(flowId) {
  const key = String(flowId);
  let slot = namespaces.get(key);
  if (!slot) {
    slot = {
      bag: Object.create(null),
      consoleSession: null,
      workspace: null,
      profiles: new Map(),
      mcpReadmeDigests: new Map(),
    };
    namespaces.set(key, slot);
  }
  return slot;
}

function profileRegistryFor(flowId) {
  return ensureNamespace(flowId).profiles;
}

function resolveFlowProfile(flowId, opts = {}) {
  return normalizeSpawnProfile(opts, profileRegistryFor(flowId));
}

function resolveFlowDriver(flowId, opts = {}) {
  return bindProfile(opts, profileRegistryFor(flowId));
}

// Listing order: built-ins, HostLink machines, then this flow's profiles.
function listFlowProfiles(flowId) {
  return [
    ...listHostEnvironments().map(localProfileInfo),
    ...[...connectedProfiles.values()].map((profile) => connectedProfileDriver(profile).info),
    ...[...profileRegistryFor(flowId).values()].map((profile) => adapterProfileDriver(profile).info),
  ];
}

function getFlowProfileInfo(flowId, name) {
  const on = String(name ?? "").trim().toLowerCase();
  const registered = registeredProfileDriver(on, profileRegistryFor(flowId));
  if (registered) return registered.info;
  const builtin = listHostEnvironments().find((item) => item.on === on);
  return builtin ? localProfileInfo(builtin) : null;
}

function detachConsoleFromNamespaces(session) {
  for (const slot of namespaces.values()) {
    if (slot.consoleSession === session) slot.consoleSession = null;
  }
}

async function ensureSession(id, opts = {}, dynamicProfiles = null) {
  const key = String(id);
  const existing = sessions.get(key);
  if (existing && !existing.closed) {
    await existing.ready;
    return existing;
  }
  if (existing?.closed) sessions.delete(key);
  const { driver, target } = bindProfile(opts, dynamicProfiles);
  if (!driver.capabilities.has("console")) throw capabilityMissing(driver.on, "console");
  const session = driver.open(key, target);
  session.rawBangOnly = driver.rawBangOnly;
  session.consoleScope = driver.consoleScope;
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
    [...extraIds]
      .filter((id) => !retained.has(id))
      .filter((id) => {
        const session = sessions.get(String(id));
        // A flow-scoped console still starting (e.g. awaiting UAC) is reclaimed by a later apply.
        return !(session?.consoleScope === "flow" && session.readyPending);
      })
      .map((id) => closeSessionById(id).catch(() => {})),
  );
}

export async function disposeHostApiContext(flowId, applyGate) {
  const id = normalizeFlowId(flowId);
  if (!id) return;
  if (applyGate && typeof applyGate === "object") applyGate.active = false;
  const bag = namespaces.get(id)?.bag;
  await closeUnretainedExtras(applyGate?.extraIds || new Set(), bag);
}

async function clearNamespace(flowId) {
  cancelInboxWaiter(String(flowId), "Host flow closed while waiting for inbox mail");
  const slot = namespaces.get(String(flowId));
  if (!slot) return { id: String(flowId), closed: true };
  const ids = collectRetainedSessionIds(slot.bag);
  if (slot.consoleSession?.id) ids.add(slot.consoleSession.id);
  else ids.add(namespaceConsoleId(flowId));
  ids.add(flowScopedConsoleId(flowId));
  namespaces.delete(String(flowId));
  forgetFlowApplyActivity(flowId);
  pendingMessages.delete(String(flowId));
  inboxOnMailAfterApplyCallbacks.delete(String(flowId));
  inboxOnMailCallbacks.delete(String(flowId));
  inboxOnMailAfterApplyErrors.delete(String(flowId));
  activeFlowApplies.delete(String(flowId));
  await Promise.all([...ids].map((id) => closeSessionById(id).catch(() => {})));
  return { id: String(flowId), closed: true };
}

function withWorkspaceCwd(flowId, opts = {}) {
  const { driver, target } = resolveFlowDriver(flowId, opts);
  if (target.cwd) return opts;
  const workspace = ensureNamespace(flowId).workspace;
  if (!workspace) return opts;
  if (!driver.capabilities.has("workspace")) return opts;
  return { ...opts, cwd: cwdForProfile(workspace, target) };
}

function hostFs(flowId) {
  return createHostFsApi(ensureNamespace(flowId), {
    resolveProfile(profile) {
      const on = profileOnOf(profile);
      if (!lookupProfileDriver(on, profileRegistryFor(flowId)).capabilities.has("files")) throw capabilityMissing(on, "files");
      return resolveFlowProfile(flowId, profile);
    },
  });
}

function requireOpenProfile(opts, label) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts) || opts.on == null || String(opts.on).trim() === "") {
    throw new HostEditError(`${label} requires { on } naming a built-in or flow-local profile.`);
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
    get lastResult() {
      const session = ensureNamespace(flowId).consoleSession;
      return session?.lastResult ? publicRunResult(session.lastResult, session) : null;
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
        if (slot.consoleSession.rawBangOnly) {
          throw new HostEditError(ADMIN_PWSH_BANG_HINT, flowId);
        }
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
        throw HostEditError.wrap(error, flowId);
      }
      const prepared = withWorkspaceCwd(flowId, parsed.profile);
      if (resolveFlowDriver(flowId, prepared).driver.rawBangOnly) {
        throw new HostEditError(ADMIN_PWSH_BANG_HINT, flowId);
      }
      const session = await ensureSession(
        consoleId,
        prepared,
        profileRegistryFor(flowId),
      );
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

function runProfileLine(driver, target, line, opts = {}, diagnostics = {}) {
  const command = String(line ?? "");
  if (!command) throw new Error("host.run requires a non-empty line.");
  const result = driver.capabilities.has("run")
    ? driver.run(target, command, opts, "run")
    : Promise.resolve(failedRunRecord("run", capabilityMissing(driver.on, "run")));
  return result.then((raw) => publicRunResult(raw, target, diagnostics));
}

// Run fn and surface any failure as a HostEditError bound to this flow.
async function withHostEditError(flowId, fn) {
  try {
    return await fn();
  } catch (error) {
    throw HostEditError.wrap(error, flowId);
  }
}

async function taskActivityFor(targetFlowId) {
  const current = readFlowApplyActivity(targetFlowId);
  const persistedLastApplyAt = await readLastHostApplyAt(targetFlowId);
  return {
    ...current,
    lastApplyAt: Math.max(Number(current.lastApplyAt) || 0, persistedLastApplyAt),
  };
}

function createHostTaskApi(flowId) {
  return {
    submit: (input) => withHostEditError(flowId, () => submitHostTask(flowId, input)),
    peek: (options = {}) => withHostEditError(flowId, () => {
      if (!options || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("host.task.peek expects an optional { tag, staleAfterMs } object.");
      }
      const unknown = Object.keys(options).filter((key) => !["tag", "staleAfterMs"].includes(key));
      if (unknown.length) throw new TypeError(`host.task.peek does not accept option(s): ${unknown.join(", ")}`);
      return peekHostTasks({
        activityFor: taskActivityFor,
        ...(options.tag == null ? {} : { tag: options.tag }),
        ...(options.staleAfterMs == null ? {} : { staleAfterMs: options.staleAfterMs }),
      });
    }),
    pick: (taskId) => withHostEditError(flowId, () => pickHostTask(flowId, taskId)),
    complete: (taskId, report) => withHostEditError(flowId, () => completeHostTask(flowId, taskId, report)),
    message: (taskId, text) => withHostEditError(flowId, () => messageHostTask(flowId, taskId, text)),
    get: (taskId) => withHostEditError(flowId, () => getHostTask(taskId)),
  };
}

function createHostInboxApi(flowId, applyGate) {
  return {
    history(options = {}) {
      try {
        return readHostMailHistory(flowId, options);
      } catch (error) {
        throw HostEditError.wrap(error, flowId);
      }
    },
    pendingCount(options = {}) {
      return pendingMailSummary(flowId, normalizeInboxSenderFilter(options, flowId)).pending;
    },
    async wait(options = {}) {
      if (!applyGate.active) throw new HostEditError("host.inbox.wait is only valid during this apply", flowId);
      if (inboxWaiters.has(flowId)) {
        throw new HostEditError("host.inbox.wait already has an active waiter for this flow.", flowId);
      }
      const timeoutMs = normalizeInboxWaitTimeoutMs(options, flowId);
      const observedSequence = applyGate.inboxWaitSequence || 0;
      const readySequence = newestPendingMessageSequence(flowId);
      if (readySequence > observedSequence) {
        applyGate.inboxWaitSequence = readySequence;
        return { reason: "message", waitedMs: 0 };
      }

      const startedAt = Date.now();
      applyGate.pauseDeadline?.();
      try {
        const outcome = await new Promise((resolve) => {
          const waiter = {
            afterSequence: observedSequence,
            cancel(reason) {
              resolve({ reason: "cancelled", sequence: observedSequence, cancelReason: reason });
            },
            resolve(sequence) {
              resolve({ reason: "message", sequence });
            },
            timer: null,
          };
          waiter.timer = setTimeout(() => {
            if (inboxWaiters.get(flowId) !== waiter) return;
            inboxWaiters.delete(flowId);
            resolve({ reason: "timeout", sequence: observedSequence });
          }, timeoutMs);
          inboxWaiters.set(flowId, waiter);
          dispatchInboxWaiterIfReady(flowId);
        });
        if (outcome.reason === "message") applyGate.inboxWaitSequence = outcome.sequence;
        return { reason: outcome.reason, waitedMs: Date.now() - startedAt };
      } finally {
        applyGate.resumeDeadline?.();
      }
    },
    onMailAfterApplyOnce(callback) {
      if (!applyGate.active) throw new HostEditError("host.inbox.onMailAfterApply is only valid during this apply", flowId);
      if (callback === null) {
        applyGate.onMailAfterApplyCallback = null;
        const cancelled = inboxOnMailAfterApplyCallbacks.delete(flowId);
        return { cancelled };
      }
      if (typeof callback !== "function") throw new HostEditError("host.inbox.onMailAfterApply requires a callback function or null to cancel.", flowId);
      applyGate.onMailAfterApplyCallback = callback;
      return { armed: true, after: "apply", event: "mail" };
    },
    onMailAfterApply(callback) {
      return this.onMailAfterApplyOnce(callback);
    },
    onMail(callback) {
      const result = setInboxOnMailListener(flowId, callback);
      if (callback === null) return result;
      const { id: _id, ...publicResult } = result;
      return publicResult;
    },
  };
}

export function createHostApi(
  flowId,
  applyGate = {
    active: true,
    extraIds: new Set(),
    observations: [],
    deadlineMs: DEFAULT_EDIT_TIMEOUT_MS,
    mediaMode: "inline",
  },
) {
  if (!flowId) throw new HostEditError("flow id is required");
  if (!applyGate.observations) applyGate.observations = [];
  const fsFor = () => hostFs(flowId);
  // File operations a registered profile serves itself, or null to use the
  // Host filesystem (which then requires the "files" capability).
  const remoteFilesFor = (value, capability) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || value.on == null) return null;
    const driver = registeredProfileDriver(profileOnOf(value), profileRegistryFor(flowId));
    if (!driver?.capabilities.has(capability)) return null;
    return driver.files({
      execute(command, options = {}) {
        return hostApi.run({ on: driver.on, maxOutputChars: options.maxOutputChars }, command, RAW_BANG_RUN);
      },
    });
  };
  const observeMedia = async (kind, decode, input, opts) => {
    if (!applyGate.active) {
      throw new HostEditError(`host.observe.${kind} is only valid during this apply`, flowId);
    }
    let decoded;
    try {
      if (kind === "image" && typeof input === "string" && /^https?:\/\//i.test(input)) {
        const response = await fetch(input);
        if (!response.ok) throw new Error("HTTP " + response.status);
        input = Buffer.from(await response.arrayBuffer());
      }
      decoded = decode(input);
      if (decoded.path) decoded = decode(await fsFor().readBytes(decoded.path, opts));
    } catch (error) {
      throw HostEditError.wrap(error, flowId);
    }
    const observation = { observe: kind, mimeType: decoded.mimeType, bytes: decoded.bytes };
    if (applyGate.mediaMode !== "handle") {
      applyGate.observations.push(observation);
      return decoded.stub;
    }
    const media = storeHostMedia(observation);
    observation.id = media.id;
    applyGate.observations.push(observation);
    return { ...decoded.stub, id: media.id };
  };
  const hostApi = {
    get id() {
      return flowId;
    },
    profile: HOST_PROFILE,
    distro: HOST_DISTRO,
    user: HOST_USER,
    get environments() {
      return listFlowProfiles(flowId);
    },
    profiles: {
      protocols: PROFILE_PROTOCOLS,
      helpers: PROFILE_HELPERS,
      doc() {
        return fs.readFileSync(HOST_PROFILES_DOC_PATH, "utf8");
      },
      list() {
        return listFlowProfiles(flowId);
      },
      register(name, adapter) {
        if (!applyGate.active) {
          throw new HostEditError("host.profiles.register is only valid during this apply", flowId);
        }
        try {
          const profile = normalizeDynamicProfile(name, adapter);
          if (listHostEnvironments().some((item) => item.on === profile.on)) {
            throw new Error(`profile ${JSON.stringify(profile.on)} is built in and cannot be replaced`);
          }
          if (registeredProfileDriver(profile.on)) {
            throw new Error(`profile ${JSON.stringify(profile.on)} is connected through HostLink and cannot be shadowed by a flow-local profile`);
          }
          profileRegistryFor(flowId).set(profile.on, profile);
          return adapterProfileDriver(profile).info;
        } catch (error) {
          throw HostEditError.wrap(error, flowId);
        }
      },
      async inject(name, options = {}) {
        if (!applyGate.active) {
          throw new HostEditError("host.profiles.inject is only valid during this apply", flowId);
        }
        const on = String(name ?? "").trim().toLowerCase();
        const driver = registeredProfileDriver(on, profileRegistryFor(flowId));
        if (!driver) {
          throw new HostEditError(`profile ${JSON.stringify(on)} is not a flow-local or connected injectable profile`, flowId);
        }
        if (!driver.inject) {
          throw new HostEditError(`profile ${JSON.stringify(on)} does not expose an interactive execution world for injection`, flowId);
        }
        try {
          return await driver.inject(options);
        } catch (error) {
          throw HostEditError.wrap(error, flowId);
        }
      },
      get(name) {
        return getFlowProfileInfo(flowId, name);
      },
      remove(name) {
        if (!applyGate.active) {
          throw new HostEditError("host.profiles.remove is only valid during this apply", flowId);
        }
        const on = String(name ?? "").trim().toLowerCase();
        return { on, removed: profileRegistryFor(flowId).delete(on) };
      },
    },
    ns: createNamespaceApi(flowId),
    get workspace() {
      return fsFor().workspace;
    },
    read(...args) {
      const remote = remoteFilesFor(args[0], "read");
      return remote ? remote.read(args[1]) : fsFor().read(...args);
    },
    readBytes(...args) {
      const remote = remoteFilesFor(args[0], "readBytes");
      return remote ? remote.readBytes(args[1]) : fsFor().readBytes(...args);
    },
    write(...args) {
      const remote = remoteFilesFor(args[0], "write");
      return remote ? remote.write(args[1], args[2]) : fsFor().write(...args);
    },
    writeBytes(...args) {
      const remote = remoteFilesFor(args[0], "writeBytes");
      return remote ? remote.writeBytes(args[1], args[2]) : fsFor().writeBytes(...args);
    },
    replace(...args) {
      return fsFor().replace(...args);
    },
    patch(...args) {
      const remote = remoteFilesFor(args[0], "patch");
      return remote ? remote.patch(args[1]) : fsFor().patch(...args);
    },
    observe: {
      image(input, opts = {}) {
        return observeMedia("image", decodeObservedImage, input, opts);
      },
      audio(input, opts = {}) {
        return observeMedia("audio", decodeObservedAudio, input, opts);
      },
    },
    async open(opts = {}, diagnostics = null) {
      if (!applyGate.active) {
        throw new HostEditError("host.open is only valid during this apply", flowId);
      }
      const requested = requireOpenProfile(opts, "host.open");
      const prepared = withWorkspaceCwd(flowId, requested);
      const { driver } = resolveFlowDriver(flowId, prepared);
      const id = driver.consoleScope === "flow" ? flowScopedConsoleId(flowId) : allocateInternalSessionId();
      applyGate.extraIds.add(id);
      const session = await ensureSession(
        id,
        prepared,
        profileRegistryFor(flowId),
      );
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
          throw HostEditError.wrap(error, flowId);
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
          throw HostEditError.wrap(error, flowId);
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
          throw HostEditError.wrap(error, flowId);
        }
      },
      source(name) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.source is only valid during this apply", flowId);
        }
        try {
          return readElevatedSource(name);
        } catch (error) {
          throw HostEditError.wrap(error, flowId);
        }
      },
      async register(input) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.register is only valid during this apply", flowId);
        }
        try {
          return await registerElevatedCapability(input);
        } catch (error) {
          throw HostEditError.wrap(error, flowId);
        }
      },
      async load(name, opts) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.load is only valid during this apply", flowId);
        }
        try {
          return await loadElevatedCapability(name, hostApi, opts);
        } catch (error) {
          throw HostEditError.wrap(error, flowId);
        }
      },
      remove(name) {
        if (!applyGate.active) {
          throw new HostEditError("host.elevated.remove is only valid during this apply", flowId);
        }
        throw new HostEditError(
          "host.elevated.remove(name) is deprecated and does not delete anything. To reload/refresh a capability, call host.elevated.load(name, opts) again and use the newly returned object. To permanently delete a registered capability, delete its capability folder directly.",
          flowId,
        );
      },
    },
    async run(profile, line, diagnostics = null) {
      try {
        const parsed = requireProfileLine(profile, line, "host.run");
        const prepared = withWorkspaceCwd(flowId, parsed.profile);
        const { driver, target } = resolveFlowDriver(flowId, prepared);
        if (driver.rawBangOnly) {
          throw new HostEditError(ADMIN_PWSH_BANG_HINT, flowId);
        }
        return await runProfileLine(driver, target, parsed.line, prepared, { rawBang: diagnostics === RAW_BANG_RUN });
      } catch (error) {
        throw HostEditError.wrap(error, flowId);
      }
    },
    message(targetId, message) {
      return queueHostMessage(flowId, targetId, message);
    },
    task: createHostTaskApi(flowId),
    _allocateFlowId() {
      if (!applyGate.active) throw new HostEditError("host._allocateFlowId is only valid during this apply", flowId);
      return reserveFlowId();
    },
    _invalidateReadmeReceipt() {
      if (!applyGate.active) throw new HostEditError("host._invalidateReadmeReceipt is only valid during this apply", flowId);
      return { id: flowId, ...invalidateReadmeReceipt(flowId) };
    },
    _restoreReadmeReceipt(receiptManualSha256 = null) {
      if (!applyGate.active) throw new HostEditError("host._restoreReadmeReceipt is only valid during this apply", flowId);
      return { id: flowId, ...restoreReadmeReceipt(flowId, receiptManualSha256) };
    },
    _releaseFlowId(targetId) {
      if (!applyGate.active) throw new HostEditError("host._releaseFlowId is only valid during this apply", flowId);
      const targetFlowId = normalizeFlowId(targetId);
      if (!targetFlowId) throw new HostEditError("host._releaseFlowId requires a flow id.", flowId);
      return { released: reservedFlowIds.delete(targetFlowId), id: targetFlowId };
    },
    _inboxPendingCountForFlow(targetId, options = {}) {
      const targetFlowId = normalizeFlowId(targetId);
      if (!targetFlowId) throw new HostEditError("host._inboxPendingCountForFlow requires a flow id.", flowId);
      return pendingMailSummary(targetFlowId, normalizeInboxSenderFilter(options, targetFlowId)).pending;
    },
    _inboxOnMailForFlow(targetId, callback) {
      const targetFlowId = normalizeFlowId(targetId);
      if (!targetFlowId) throw new HostEditError("host._inboxOnMailForFlow requires a flow id.", flowId);
      return setInboxOnMailListener(targetFlowId, callback);
    },
    inbox: createHostInboxApi(flowId, applyGate),
    async close() {
      return clearNamespace(flowId);
    },
    list() {
      return [...sessions.values()].filter((session) => !session.closed).map((session) => session.info());
    },
  };
  Object.defineProperty(hostApi, "id", {
    value: flowId,
    enumerable: true,
    writable: false,
    configurable: false,
  });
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
  for (const flowId of [...inboxWaiters.keys()]) {
    cancelInboxWaiter(flowId, `Host runtime closed while waiting for inbox mail: ${reason}`);
  }
  const open = [...sessions.values()];
  sessions.clear();
  namespaces.clear();
  pendingMessages.clear();
  inboxOnMailAfterApplyCallbacks.clear();
  inboxOnMailCallbacks.clear();
  inboxOnMailAfterApplyErrors.clear();
  activeFlowApplies.clear();
  reservedFlowIds.clear();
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

function clipMiddleText(value, maxChars) {
  const text = String(value ?? "");
  const budget = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (text.length <= budget) return { text, truncated: false, omittedChars: 0 };
  if (budget === 0) return { text: "", truncated: text.length > 0, omittedChars: text.length };
  if (budget <= UNBOUND_BANG_MIDDLE_MARKER.length + 2) {
    const head = Math.ceil(budget / 2);
    const tail = Math.floor(budget / 2);
    return {
      text: text.slice(0, head) + (tail ? text.slice(-tail) : ""),
      truncated: true,
      omittedChars: text.length - budget,
    };
  }
  const visible = budget - UNBOUND_BANG_MIDDLE_MARKER.length;
  const head = Math.ceil(visible / 2);
  const tail = Math.floor(visible / 2);
  return {
    text: text.slice(0, head) + UNBOUND_BANG_MIDDLE_MARKER + text.slice(-tail),
    truncated: true,
    omittedChars: text.length - visible,
  };
}

function projectUnboundBangResults(
  entries,
  maxApplyTextChars = UNBOUND_BANG_APPLY_TEXT_BUDGET_CHARS,
  maxCellTextChars = UNBOUND_BANG_CELL_TEXT_BUDGET_CHARS,
) {
  const rows = Array.isArray(entries) ? entries : [];
  let remainingApply = Math.max(0, Math.floor(Number(maxApplyTextChars) || 0));
  const perCellLimit = Math.max(0, Math.floor(Number(maxCellTextChars) || 0));

  return rows.map((entry, rowIndex) => {
    const cell = entry?.cell || {};
    const result = entry?.result || {};
    const stdoutText = String(result.stdout ?? "");
    const stderrText = String(result.stderr ?? "");
    const rowsLeft = rows.length - rowIndex;
    const fairApplyShare = rowsLeft > 0 ? Math.floor(remainingApply / rowsLeft) : 0;
    const cellBudget = Math.min(perCellLimit, fairApplyShare);

    let stdoutBudget = 0;
    let stderrBudget = 0;
    if (stdoutText.length && !stderrText.length) {
      stdoutBudget = cellBudget;
    } else if (!stdoutText.length && stderrText.length) {
      stderrBudget = cellBudget;
    } else if (stdoutText.length && stderrText.length) {
      const half = Math.floor(cellBudget / 2);
      if (stdoutText.length <= half) {
        stdoutBudget = stdoutText.length;
        stderrBudget = Math.max(0, cellBudget - stdoutBudget);
      } else if (stderrText.length <= half) {
        stderrBudget = stderrText.length;
        stdoutBudget = Math.max(0, cellBudget - stderrBudget);
      } else {
        stdoutBudget = Math.ceil(cellBudget / 2);
        stderrBudget = Math.floor(cellBudget / 2);
      }
    }

    const stdoutClip = clipMiddleText(stdoutText, stdoutBudget);
    const stderrClip = clipMiddleText(stderrText, stderrBudget);
    remainingApply = Math.max(0, remainingApply - stdoutClip.text.length - stderrClip.text.length);
    const stdout = {
      text: stdoutClip.text,
      chars: stdoutText.length,
      truncated: Boolean(result.stdoutTruncated || stdoutClip.truncated),
      omittedChars: stdoutClip.omittedChars,
    };
    const stderr = {
      text: stderrClip.text,
      chars: stderrText.length,
      truncated: Boolean(result.stderrTruncated || stderrClip.truncated),
      omittedChars: stderrClip.omittedChars,
    };
    return {
      ref: bangTraceLabel(cell),
      status: result.status ?? null,
      stdout: stdout.text,
      stderr: stderr.text,
      error: result.error ?? null,
      ...(result.durationMs != null ? { durationMs: result.durationMs } : {}),
      ...(result.profile || result.on || cell.profile ? { profile: result.profile || result.on || cell.profile } : {}),
      stdoutChars: stdout.chars,
      stderrChars: stderr.chars,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      ...(stdout.omittedChars ? { stdoutOmittedChars: stdout.omittedChars } : {}),
      ...(stderr.omittedChars ? { stderrOmittedChars: stderr.omittedChars } : {}),
    };
  });
}

function createBangDispatcher(host, cells, sessionId, trace, unboundResults = []) {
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
  const traced = (cell, suffix, args, invoke) =>
    trace.call(`${bangTraceLabel(cell)}${suffix ? ` ${suffix}` : ""}`, args, invoke);
  return Object.freeze({
    async run(index) {
      const cell = requireCell(index, "run");
      const result = await traced(cell, "", bangTraceArgs(cell), () => host.run({ on: cell.profile }, cell.payload, RAW_BANG_RUN));
      if (!cell.target) unboundResults.push({ cell, result });
      return result;
    },
    write(index) {
      const cell = requireCell(index, "write");
      return traced(cell, "", bangTraceArgs(cell), () => host.write({ on: cell.profile }, cell.path, cell.payload));
    },
    patch(index) {
      const cell = requireCell(index, "patch");
      return traced(cell, "", bangTraceArgs(cell), () => host.patch({ on: cell.profile }, cell.payload));
    },
    open(index) {
      const cell = requireCell(index, "console");
      return traced(cell, "[open]", [cell.target], () => {
        if (!cell.profile || cell.shorthand) {
          throw new HostEditError(`bang console cell ${index} cannot create a console`, sessionId);
        }
        return host.open({ on: cell.profile }, RAW_BANG_RUN);
      });
    },
    async console(index, handle) {
      const cell = requireCell(index, "console");
      const result = await traced(cell, "[run]", bangTraceArgs(cell), () =>
        {
          if (handle == null) {
            throw new HostEditError(`bang console target ${cell.target} does not exist`, sessionId);
          }
          return requireConsole(cell, handle).run(cell.payload, { [RAW_BANG_RUN]: true });
        },
      );
      if (!cell.resultTarget) unboundResults.push({ cell, result });
      return result;
    },
  });
}

const STRING_SEEK_BRIDGE = "__hostStringSeekBridge";

export function installStringSeek(sandbox) {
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

function createApplyTimers(sessionId) {
  let nextId = 1;
  let rejectTimerError;
  let disposed = false;
  const timers = new Map();
  const errored = new Promise((_, reject) => {
    rejectTimerError = reject;
  });

  function normalizeDelay(delay) {
    const value = Number(delay ?? 0);
    if (!Number.isFinite(value) || value <= 0) return 0;
    return Math.min(Math.floor(value), 0x7fffffff);
  }

  function setTimeoutCompat(callback, delay = 0, ...args) {
    if (disposed) throw new HostEditError("setTimeout is unavailable after this apply ends", sessionId);
    if (typeof callback !== "function") {
      throw new TypeError("Host sandbox setTimeout requires a function callback.");
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      timers.delete(id);
      if (disposed) return;
      try {
        callback(...args);
      } catch (error) {
        rejectTimerError(error);
      }
    }, normalizeDelay(delay));
    timers.set(id, timer);
    return id;
  }

  function clearTimeoutCompat(id) {
    const timer = timers.get(Number(id));
    if (!timer) return;
    clearTimeout(timer);
    timers.delete(Number(id));
  }

  function dispose() {
    disposed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }

  return Object.freeze({ setTimeout: setTimeoutCompat, clearTimeout: clearTimeoutCompat, errored, dispose });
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
  const applyTimers = createApplyTimers(sessionId);
  const sandbox = {
    host,
    console: consoleProxy,
    setTimeout: applyTimers.setTimeout,
    clearTimeout: applyTimers.clearTimeout,
  };
  vm.createContext(sandbox, { name: `host-js:${sessionId}` });
  installStringSeek(sandbox);
  const deadline = createDeadlineControl(deadlineMs, sessionId);
  const gateStore = {
    pauseDeadline: () => deadline.pause(),
    resumeDeadline: () => deadline.resume(),
    flowId: sessionId,
    hostApi: applyGate?.hostApi ?? host,
    applyGate,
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
      return Promise.race([pending, deadline.expired, applyTimers.errored]);
    });
  } finally {
    applyTimers.dispose();
    deadline.dispose();
  }
}

const observedMedia = new WeakMap();

function wrapEditResult(sessionId, value, logs, observations = [], mail = [], inboxError = "", unboundResults = []) {
  const frozen = freezeResult(value);
  const payload = { id: sessionId, value: frozen };
  if (unboundResults.length) payload.unboundResults = freezeResult(projectUnboundBangResults(unboundResults));
  if (mail.length) payload.mail = freezeResult(mail);
  if (inboxError) payload.inboxError = inboxError;
  if (logs.length > 0) payload.logs = logs;
  if (observations.length > 0) {
    payload.observe = observations.map((item) => ({
      observe: item.observe,
      mimeType: item.mimeType,
      bytes: item.bytes.length,
      ...(item.id ? { id: item.id } : {}),
    }));
    const inline = observations.filter((item) => !item.id);
    if (inline.length) {
      observedMedia.set(
        payload,
        inline.map((item) => ({ observe: item.observe, mimeType: item.mimeType, bytes: item.bytes })),
      );
    }
  }
  return payload;
}

export function hostEditToMcpResult(result) {
  return mcpContentFromHostEdit(result, observedMedia.get(result) || []);
}

function failWithSession(sessionId, error, traceback = "") {
  if (error instanceof HostEditError) {
    if (!error.sessionId) error.sessionId = sessionId;
    if (traceback && !error.hostTraceback) error.hostTraceback = traceback;
    throw error;
  }
  const wrapped = HostEditError.wrap(error, sessionId);
  if (traceback) wrapped.hostTraceback = traceback;
  throw wrapped;
}

/**
 * Run a host-console snippet against one flow slot.
 * Omit `id` to allocate; always returned. Same `id` isolates this agent's
 * `host.ns` from others. `host.run` is always one-shot. Persistent shells
 * hang on `host.ns` (default `host.ns.console` after `run({ on }, line)`, or
 * `host.open({ on })` handles assigned to own keys of `host.ns`). Each apply
 * is a new JS evaluation.
 */
export async function runHostEdit(edit, { timeoutMs, id, mediaMode = "inline" } = {}) {
  const source = String(edit ?? "");
  if (!source.trim()) throw new HostEditError("edit must be a non-empty string.", normalizeFlowId(id));
  if (source.length > MAX_EDIT_CHARS) {
    throw new HostEditError(`edit exceeds ${MAX_EDIT_CHARS} characters.`, normalizeFlowId(id));
  }
  const normalizedMediaMode = String(mediaMode ?? "inline").trim().toLowerCase();
  if (normalizedMediaMode !== "inline" && normalizedMediaMode !== "handle") {
    throw new HostEditError(`mediaMode must be \"inline\" or \"handle\", got ${JSON.stringify(mediaMode)}.`, normalizeFlowId(id));
  }

  const sessionId = normalizeFlowId(id) || allocateFlowId();
  reservedFlowIds.delete(sessionId);
  const trace = createApplyTrace();
  let bang;
  try {
    bang = transformBangCells(source);
  } catch (error) {
    if (error instanceof BangSyntaxError) {
      trace.syntax(`bang[${error.bangIndex ?? "?"}]@L${error.headerLine ?? "?"} syntax`, error);
    }
    failWithSession(sessionId, error, trace.renderFailure(error));
  }
  const deadlineMs = normalizeEditTimeoutMs(timeoutMs);
  const logs = [];
  const applyGate = {
    active: true,
    extraIds: new Set(),
    observations: [],
    deadlineMs,
    mediaMode: normalizedMediaMode,
    onMailAfterApplyCallback: undefined,
  };
  activeFlowApplies.set(sessionId, (activeFlowApplies.get(sessionId) || 0) + 1);
  const rawHost = createHostApi(sessionId, applyGate);
  applyGate.hostApi = rawHost;
  const host = createTracedHostApi(rawHost, trace);
  const unboundResults = [];
  const bangDispatcher = createBangDispatcher(rawHost, bang.cells, sessionId, trace, unboundResults);
  markFlowApplyStarted(sessionId);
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
    if (/host apply deadline exceeded/i.test(String(error?.message || error)) && waitingForUacSession(sessionId)) {
      const uacError = new HostEditError(
        "waiting for UAC: windows-pwsh-admin is still pending approval. If the user approves the existing UAC prompt later, reuse this same pending admin console/session on the next apply; do not issue a second UAC request.",
        sessionId,
      );
      failWithSession(
        sessionId,
        uacError,
        trace.renderFailure(uacError),
      );
    }
    failWithSession(sessionId, error, trace.renderFailure(error));
  } finally {
    cancelInboxWaiter(sessionId, "Host apply ended while inbox wait was still active");
    applyGate.active = false;
    const bag = namespaces.get(sessionId)?.bag;
    await closeUnretainedExtras(applyGate.extraIds, bag);
    const nextActive = Math.max(0, (activeFlowApplies.get(sessionId) || 1) - 1);
    if (nextActive) activeFlowApplies.set(sessionId, nextActive);
    else activeFlowApplies.delete(sessionId);
    markFlowApplyFinished(sessionId);
    if (typeof applyGate.onMailAfterApplyCallback === "function") {
      inboxOnMailAfterApplyCallbacks.set(sessionId, applyGate.onMailAfterApplyCallback);
    }
  }
  const mail = takeHostMail(sessionId);
  if (mail.length && inboxOnMailAfterApplyCallbacks.delete(sessionId)) {
    logs.push("WARNING: automatically cancelled host.inbox.onMailAfterApply because this host_apply claimed queued mail for the same flow.");
  }
  dispatchInboxOnMailAfterApplyIfReady(sessionId);
  dispatchInboxOnMailIfReady(sessionId);
  const inboxError = inboxOnMailAfterApplyErrors.get(sessionId) || "";
  if (inboxError) inboxOnMailAfterApplyErrors.delete(sessionId);
  return wrapEditResult(sessionId, value, logs, applyGate.observations, mail, inboxError, unboundResults);
}
