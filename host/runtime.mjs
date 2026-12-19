import { finishApplyEffects, abortApplyEffects } from './apply/effects.mjs';
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { HOST_MAX_OUTPUT_CHARS } from "./defaults.mjs";
import { requireProfileLine } from "./environments.mjs";
import {
  closeAllHostBrowserSessions,
  closeHostBrowserSession,
  isHostBrowserSession,
  launchHostBrowser,
} from "./automation/browser.mjs";
import { applyDeadlineGate } from "./apply/gate.mjs";
import { recognizeOcr } from "./ocr.mjs";
import {
  attachHostCdp,
  closeAllHostCdpSessions,
  closeHostCdpSession,
  isHostCdpHandle,
  listHostCdpTargets,
  openHostCdpPage,
} from "./automation/cdp.mjs";
import {
  attachHostFrida,
  closeAllHostFridaSessions,
  closeHostFridaSession,
  isHostFridaHandle,
  listHostFridaProcesses,
} from "./frida.mjs";
import { closeHostGuiWorker, createHostGuiApi } from "./automation/gui.mjs";
import { createHostDesktopApi } from "./automation/desktop.mjs";
import { createHostMcpApi } from "./ns-mcp.mjs";
import { createHostFsApi, cwdForProfile } from "./fs.mjs";
import { prepareObservedAudio } from "./observe-audio.mjs";
import { readFlowRealm } from "./realm.mjs";
import {
  cropObservedImage,
  decodeObservedAudio,
  decodeObservedImage,
  freezeJsonValue,
  mcpContentFromHostEdit,
} from "./observe.mjs";
import {
  PROFILE_PROTOCOLS,
} from "./profiles/protocols.mjs";
import { FLOW_ID_RULE, isValidFlowId } from "./flow-id.mjs";
import { errorCodeOf, GENERIC_ERROR_CODE, HostError } from "./errors.mjs";
import { requestHostRestart } from "./restart.mjs";
import { activeHostLinkAuth } from "./link/auth.mjs";
import { readHostDoc } from "./docs.mjs";
import {
  forgetFlowApplyActivity,
  hasFlowApplyActivity,
  markFlowApplyFinished,
  markFlowApplyStarted,
  markFlowMailClaimed,
  readFlowApplyActivity,
} from "./flow-activity.mjs";
import { BangSyntaxError, transformBangCells } from "./bang.mjs";
import {
  bangTraceArgs,
  bangTraceLabel,
  createApplyTrace,
  createTracedHostApi,
} from "./apply/trace.mjs";
import { seekText } from "./seek.mjs";
import { appendHostMail, readHostMailHistory } from "./mail-store.mjs";
import { readLastHostApplyAt } from "./apply/log.mjs";
import { processServices } from "./services.mjs";
import { selfBindingStore } from "./self-binding-store.mjs";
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
  isSelfProviderCapability,
  listElevatedCapabilities,
  loadElevatedCapability,
  readElevatedDoc,
  readElevatedSource,
  registerElevatedCapability,
} from "./elevated/loader.mjs";
import {
  failedRunRecord,
  truncateText,
} from "./profiles/session.mjs";
import { PROFILE_HELPERS } from "./profiles/helpers.mjs";
import { adapterProfileDriver, normalizeDynamicProfile } from "./profiles/adapter.mjs";
import { closeRemoteHostConnections, forgetRemoteHostFlow } from "./profiles/remote.mjs";
import {
  assertFlowProfileNameFree,
  capabilityMissing,
  listProfileInfos,
  lookupProfileDriver,
  profileInfo,
  profileOnOf,
  registeredProfileDriver,
  resolveProfile,
} from "./profiles/registry.mjs";
import {
  attachConnectedProfile as attachHostLinkProfile,
  describeActiveHostLinkTransfers,
  detachConnectedProfile,
  listConnectedProfiles,
} from "./profiles/hostlink.mjs";

export const DEFAULT_EDIT_TIMEOUT_MS = 25_000;
export const MAX_EDIT_TIMEOUT_MS = 30_000;
export const MAX_EDIT_CHARS = 100_000;
export const MAX_PEER_MESSAGE_CHARS = 100_000;
export const DEFAULT_INBOX_WAIT_TIMEOUT_MS = 600_000;
export const MAX_INBOX_WAIT_TIMEOUT_MS = 0x7fffffff;

const sessions = new Map();
const namespaces = new Map();
const pendingMessages = new Map();
const inboxWaiters = new Map();
const inboxOnMailAfterApplyCallbacks = new Map();
const inboxOnMailCallbacks = new Map();
const inboxOnMailAfterApplyErrors = new Map();
const hostSelfBindings = processServices.map("host.self-bindings.v1");
const activeFlowApplies = new Map();
const reservedFlowIds = new Set();
let nextPeerMessageSequence = 1;
const consoleHandles = new WeakSet();
const RAW_BANG_RUN = Symbol("host.raw-bang-run");
const UNBOUND_BANG_CELL_TEXT_BUDGET_CHARS = 8_000;
const UNBOUND_BANG_APPLY_TEXT_BUDGET_CHARS = 16_000;
const UNBOUND_BANG_MIDDLE_MARKER = "\n... <middle omitted> ...\n";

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

function bindHostSelf(flowId, { provider, activeReceive, target = null, senders = undefined, transfer = false } = {}) {
  const kind = String(provider || "").trim();
  if (!kind) throw new HostEditError("host self binding requires a provider.", flowId);
  const store = isSelfProviderCapability(kind) ? selfBindingStore() : null;
  const persisted = store?.get(flowId) || null;
  const current = hostSelfBindings.get(flowId);
  const priorProvider = current?.provider || persisted?.provider || null;
  if (priorProvider && priorProvider !== kind && transfer !== true) {
    throw new HostEditError(`Host flow ${flowId} is already bound to ${priorProvider}. Explicit provider transfer required.`, flowId, {
      code: "HOST_SELF_ALREADY_BOUND",
    });
  }
  // Explicit self transfer changes only the provider delivery endpoint. The
  // Host flow identity and directed mail subscription graph do not change.
  if (store) {
    // Promote existing provider-specific sender lists into the Host-owned Self
    // graph on first bind, then retain that graph on all later transfers.
    let senderAllowlist = persisted?.senders;
    if (!senderAllowlist && current?.activeReceive?.list) {
      senderAllowlist = current.activeReceive.list();
    }
    store.set(flowId, { provider: kind, target, senders: senderAllowlist || senders });
  }
  if (priorProvider && priorProvider !== kind) setInboxOnMailListener(flowId, null);
  hostSelfBindings.set(flowId, { provider: kind, activeReceive });
  return { id: flowId, provider: kind, activeReceive: Boolean(activeReceive) };
}

function hostSelfProviderOf(flowId) {
  const id = String(flowId);
  return hostSelfBindings.get(id)?.provider || selfBindingStore().get(id)?.provider || null;
}

// The durable sender allowlist of a flow's Self. A provider replaces it only
// while it is the persisted provider of that flow; otherwise nothing changes.
function setHostSelfSenders(flowId, senders, { provider } = {}) {
  const store = selfBindingStore();
  const saved = store.get(flowId);
  if (!saved || (provider && saved.provider !== provider)) return false;
  store.setSenders(flowId, [...senders]);
  return true;
}

function createHostSelfApi(flowId) {
  return Object.freeze({
    get id() { return flowId; },
    get provider() { return hostSelfProviderOf(flowId); },
    get activeReceive() {
      const implementation = hostSelfBindings.get(flowId)?.activeReceive;
      if (!implementation || ["add", "remove", "list"].some((name) => typeof implementation[name] !== "function")) {
        throw new HostEditError("host.self.activeReceive requires a bound agent with active receive support.", flowId, {
          code: "HOST_SELF_ACTIVE_RECEIVE_UNAVAILABLE",
        });
      }
      return implementation;
    },
  });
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

// Profile resolution lives in host/profiles/registry.mjs; the kernel binds the
// result to a flow and reports failures as HostEditError.
function bindProfile(opts = {}, flowProfiles = null) {
  try {
    return resolveProfile(opts, flowProfiles);
  } catch (error) {
    throw HostEditError.wrap(error);
  }
}

// HostLink names must not collide with any flow's registered profile.
export function attachConnectedProfile(name, adapter, metadata = {}) {
  return attachHostLinkProfile(name, adapter, metadata, {
    isFlowProfile: (on) => [...namespaces.values()].some((slot) => slot.profiles?.has(on)),
  });
}

export { detachConnectedProfile, listConnectedProfiles };

export function normalizeSpawnProfile(opts = {}, dynamicProfiles = null) {
  return bindProfile(opts, dynamicProfiles).target;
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
        throw new Error(session.rawBangHint);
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
      humanize: true,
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
  return listProfileInfos(profileRegistryFor(flowId));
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
  session.rawBangHint = driver.rawBangHint;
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
  forgetRemoteHostFlow(String(flowId));
  hostSelfBindings.delete(String(flowId));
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
          throw new HostEditError(slot.consoleSession.rawBangHint, flowId);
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
      const { driver } = resolveFlowDriver(flowId, prepared);
      if (driver.rawBangOnly) {
        throw new HostEditError(driver.rawBangHint, flowId);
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

// A realm pins its workspace; it offers no way to move it.
function workspaceApiFor(flowId) {
  const workspace = hostFs(flowId).workspace;
  return readFlowRealm(flowId) ? { get: () => workspace.get() } : workspace;
}

function createNamespaceApi(flowId) {
  const slot = ensureNamespace(flowId);
  return new Proxy(slot.bag, {
    get(target, prop, receiver) {
      if (prop === "console") return namespaceConsoleHandle(flowId);
      if (prop === "mcp") return createHostMcpApi(slot.mcpReadmeDigests);
      if (prop === "workspace") return workspaceApiFor(flowId);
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
      if (prop === "workspace") return { configurable: true, enumerable: true, value: workspaceApiFor(flowId) };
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

// host.link: HostLink pairing on this Host. Approve only a code that a person
// read from the remote machine's own screen.
function createHostLinkPairingApi() {
  const auth = () => {
    const value = activeHostLinkAuth();
    if (!value) throw new HostError("HOST_LINK_UNAVAILABLE", "HostLink is not running in this Host process.");
    return value;
  };
  return Object.freeze({
    mode: () => auth().mode,
    pending: () => auth().pending(),
    approve: (code) => auth().approve(code),
    devices: () => auth().devices(),
    forget: (name) => auth().forget(name),
  });
}

export function createHostApi(
  flowId,
  applyGate = {
    active: true,
    extraIds: new Set(),
    observations: [],
    deadlineMs: DEFAULT_EDIT_TIMEOUT_MS,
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
    let items;
    try {
      if (kind === "image" && typeof input === "string" && /^https?:\/\//i.test(input)) {
        const response = await fetch(input);
        if (!response.ok) throw new Error("HTTP " + response.status);
        input = Buffer.from(await response.arrayBuffer());
      }
      const batch = kind === "audio" && Array.isArray(input);
      items = [];
      // Stage the whole batch before publishing. Keep ffmpeg conversions bounded and ordered.
      for (const source of batch ? input : [input]) {
        let decoded = decode(source);
        if (decoded.path) decoded = decode(await fsFor().readBytes(decoded.path, opts));
        if (kind === "audio") items.push(...await prepareObservedAudio(decoded, opts));
        else if (opts?.crop !== undefined) items.push(await cropObservedImage(decoded, opts.crop, opts.unit));
        else items.push(decoded);
      }
    } catch (error) {
      throw HostEditError.wrap(error, flowId);
    }
    for (const { mimeType, bytes, stub, geometry } of items) {
      applyGate.observations.push({ observe: kind, mimeType, bytes, channel: stub.channel, ...geometry });
    }
    return kind === "audio" && (Array.isArray(input) || opts?.channels) ? items.map(item => item.stub) : items[0].stub;
  };
  const hostApi = {
    doc: readHostDoc,
    get id() {
      return flowId;
    },
    get humanize() {
      return ensureNamespace(flowId).humanize;
    },
    set humanize(value) {
      if (typeof value !== "boolean") throw new TypeError("host.humanize must be a boolean");
      ensureNamespace(flowId).humanize = value;
    },
    self: createHostSelfApi(flowId),
    get environments() {
      return listFlowProfiles(flowId);
    },
    profiles: {
      protocols: PROFILE_PROTOCOLS,
      helpers: PROFILE_HELPERS,
      list() {
        return listFlowProfiles(flowId);
      },
      register(name, adapter) {
        if (!applyGate.active) {
          throw new HostEditError("host.profiles.register is only valid during this apply", flowId);
        }
        try {
          const profile = normalizeDynamicProfile(name, adapter);
          assertFlowProfileNameFree(profile.on);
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
        return profileInfo(name, profileRegistryFor(flowId));
      },
      remove(name) {
        if (!applyGate.active) {
          throw new HostEditError("host.profiles.remove is only valid during this apply", flowId);
        }
        const on = String(name ?? "").trim().toLowerCase();
        return { on, removed: profileRegistryFor(flowId).delete(on) };
      },
    },
    remote: {
      readme(on, task = "") {
        if (!applyGate.active) throw new HostEditError("host.remote.readme requires an active apply", flowId);
        const driver = lookupProfileDriver(String(on).toLowerCase(), profileRegistryFor(flowId));
        if (!driver?.readme || !driver.capabilities.has("readme")) throw capabilityMissing(String(on), "readme");
        return driver.readme(flowId, String(task));
      },
      host_apply(on, source) {
        if (!applyGate.active) throw new HostEditError("host.remote.host_apply requires an active apply", flowId);
        const driver = lookupProfileDriver(String(on).toLowerCase(), profileRegistryFor(flowId));
        if (!driver?.hostApply || !driver.capabilities.has("host_apply")) throw capabilityMissing(String(on), "host_apply");
        return driver.hostApply(flowId, String(source), {
          onMedia: (kind, bytes) => kind === "image"
            ? observeMedia("image", decodeObservedImage, bytes, {})
            : observeMedia("audio", decodeObservedAudio, bytes, {}),
        });
      },
    },
    ns: createNamespaceApi(flowId),
    get workspace() {
      return workspaceApiFor(flowId);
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
      const remote = remoteFilesFor(args[0], "replace");
      return remote ? remote.replace(args[1], args[2], args[3], args[4]) : fsFor().replace(...args);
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
    ocr(input, options = {}) {
      if (!applyGate.active) throw new HostEditError("host.ocr is only valid during this apply", flowId);
      return recognizeOcr(input, options, { readPath: (file) => fsFor().readBytes(file) });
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
      async list(options) {
        if (!applyGate.active) {
          throw new HostEditError("host.frida.list is only valid during this apply", flowId);
        }
        try {
          return await listHostFridaProcesses(options);
        } catch (error) {
          throw HostEditError.wrap(error, flowId);
        }
      },
      async attach(target, options) {
        if (!applyGate.active) {
          throw new HostEditError("host.frida.attach is only valid during this apply", flowId);
        }
        try {
          const handle = await attachHostFrida(target, options);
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
        return listElevatedCapabilities({ check: true });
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
          throw new HostEditError(driver.rawBangHint, flowId);
        }
        return await runProfileLine(driver, target, parsed.line, prepared, { rawBang: diagnostics === RAW_BANG_RUN });
      } catch (error) {
        throw HostEditError.wrap(error, flowId);
      }
    },
    message(targetId, message) {
      return queueHostMessage(flowId, targetId, message);
    },
    _bindSelf(binding) {
      return bindHostSelf(flowId, binding);
    },
    // Self state for provider capabilities: this flow's durable allowlist, and
    // which provider owns any flow (a provider stops waking a flow it lost).
    _selfSenders() {
      return selfBindingStore().get(flowId)?.senders || null;
    },
    _setSelfSenders(senders, options) {
      return setHostSelfSenders(flowId, senders, options);
    },
    _selfProviderOf(otherFlowId) {
      return hostSelfProviderOf(otherFlowId);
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
    restart() {
      return requestHostRestart();
    },
    link: createHostLinkPairingApi(),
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
  for (const flowId of namespaces.keys()) forgetRemoteHostFlow(flowId);
  await closeRemoteHostConnections();
  sessions.clear();
  namespaces.clear();
  pendingMessages.clear();
  hostSelfBindings.clear();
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
    const transfers = describeActiveHostLinkTransfers();
    rejectExpired(new HostEditError(`host apply deadline exceeded after ${deadlineMs}ms${transfers ? `. ${transfers}` : ""}`, sessionId));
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
    if (cell.operation === "readme" || cell.operation === "host_apply") {
      return { ref: bangTraceLabel(cell), profile: cell.profile, value: result };
    }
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
    async readme(index) {
      const cell = requireCell(index, "readme");
      const result = await traced(cell, "", bangTraceArgs(cell), () => host.remote.readme(cell.profile, cell.payload));
      if (!cell.target) unboundResults.push({ cell, result });
      return result;
    },
    async host_apply(index) {
      const cell = requireCell(index, "host_apply");
      const result = await traced(cell, "", bangTraceArgs(cell), () => host.remote.host_apply(cell.profile, cell.payload));
      if (!cell.target) unboundResults.push({ cell, result });
      return result;
    },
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
    return await applyDeadlineGate.run(gateStore, () => {
      const run = vm.runInContext(`(async (${dispatcherName}) => {\n${source}\n})`, sandbox);
      const pending = run(dispatcher).then(value => finishApplyEffects(value, applyGate), error => {
        abortApplyEffects(applyGate, error);
        throw error;
      });
      return Promise.race([pending, deadline.expired, applyTimers.errored]);
    });
  } catch (error) {
    abortApplyEffects(applyGate, error);
    throw error;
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
      ...(item.channel ? { channel: item.channel } : {}),
      ...(item.crop ? { width: item.width, height: item.height, sourceWidth: item.sourceWidth, sourceHeight: item.sourceHeight, crop: item.crop } : {}),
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
  // A remote failure remains an exception; append its original traceback once.
  let remote = error;
  while (remote && !remote.remoteTraceback && remote.cause && remote.cause !== remote) remote = remote.cause;
  if (remote?.remoteTraceback && traceback && !traceback.includes(remote.remoteTraceback)) {
    traceback += `\n\nRemote Host ${remote.remoteProfile} (${remote.remoteFlowId || "unknown flow"}):\n${remote.remoteTraceback}`;
  }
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
export async function runHostEdit(edit, { timeoutMs, id } = {}) {
  const source = String(edit ?? "");
  if (!source.trim()) throw new HostEditError("edit must be a non-empty string.", normalizeFlowId(id));
  if (source.length > MAX_EDIT_CHARS) {
    throw new HostEditError(`edit exceeds ${MAX_EDIT_CHARS} characters.`, normalizeFlowId(id));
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
  const realm = readFlowRealm(sessionId);
  if (realm) {
    try {
      hostFs(sessionId).workspace.set({ on: realm.workspace.on, cwd: realm.workspace.cwd });
    } catch (error) {
      failWithSession(sessionId, error);
    }
  }
  const deadlineMs = normalizeEditTimeoutMs(timeoutMs);
  const logs = [];
  const applyGate = {
    active: true,
    extraIds: new Set(),
    observations: [],
    deadlineMs,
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
