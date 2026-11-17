import { spawn } from "node:child_process";
import { injectCachedProfileHelper } from "../profile-helper-inject.mjs";
import { defaultEndRegex } from "./protocols.mjs";
import {
  commandTimeoutError,
  failedRunRecord,
  HostDirectSession,
  HostShellSession,
  normalizeOutputChars,
  normalizeTimeoutMs,
  runSpawnedLine,
  truncateText,
} from "./session.mjs";

// The adapter driver: a profile registered from an adapter object, either
// flow-local (host.profiles.register) or connected over HostLink. An adapter
// is an interactive `execute` world, or `oneShot` and `console` process specs,
// plus optional `fileOps`.

const PROFILE_NAME_RE = /^[a-z][a-z0-9-]*$/;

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

export function normalizeDynamicProfile(name, input) {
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
    // replace is optional so adapters written before it existed still register;
    // without it host.replace on this profile reports the missing capability.
    const replace = input.fileOps.replace;
    if (replace != null && typeof replace !== "function") {
      throw new Error(`profile ${JSON.stringify(on)} fileOps.replace must be a function`);
    }
    const methods = replace ? [...required, "replace"] : required;
    fileOps = Object.freeze(Object.fromEntries(methods.map((method) => [method, input.fileOps[method].bind(input.fileOps)])));
  }
  if (typeof oneShot !== "function" && typeof execute !== "function" && !consoleAdapter && !fileOps) {
    throw new Error(`profile ${JSON.stringify(on)} must provide oneShot, execute, console, and/or fileOps`);
  }
  const description = input.description == null ? "" : String(input.description);
  const capabilities = Object.freeze([
    ...(typeof oneShot === "function" || typeof execute === "function" ? ["run"] : []),
    ...(consoleAdapter || typeof execute === "function" ? ["console"] : []),
    ...(fileOps ? ["read", "readBytes", "write", "writeBytes", ...(fileOps.replace ? ["replace"] : []), "patch"] : []),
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
export function adapterProfileDriver(profile, { resolveCurrent = (target) => target, prepareExecute = null } = {}) {
  const on = profile.on;
  const strategy = adapterStrategy(profile);
  const interactive = typeof profile.adapter?.execute === "function";
  return Object.freeze({
    on,
    info: { on, dynamic: true, description: profile.description, capabilities: [...profile.capabilities] },
    capabilities: new Set(profile.capabilities),
    rawBangOnly: false,
    rawBangHint: null,
    consoleScope: "call",
    bind(bag) {
      return bindAdapterProfile(profile, bag);
    },
    run(target, line, opts = {}, id = "run") {
      if (interactive) return executeAdapterProfile(target, line, opts, id, prepareExecute);
      return runSpawnedLine(() => strategy.spawnOneShot(target, strategy.wrapCommandWithCwd(line, target.cwd)), opts, id);
    },
    open(id, target) {
      if (interactive) {
        return new HostDirectSession({ id, ...target }, (line, opts, sessionId) =>
          executeAdapterProfile(resolveCurrent(target), line, opts, sessionId, prepareExecute));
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

export async function executeDirectProfileRaw(profile, line, { timeoutMs, maxOutputChars } = {}, id = "run") {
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

// One execute call; `prepare` (e.g. helper injection) runs first and its
// failure becomes the call's error.
async function executeAdapterProfile(profile, line, opts = {}, id = "run", prepare = null) {
  const startedAt = Date.now();
  if (prepare) {
    try {
      await prepare(profile);
    } catch (error) {
      return { ...failedRunRecord(id, error), durationMs: Date.now() - startedAt };
    }
  }
  const result = await executeDirectProfileRaw(profile, line, opts, id);
  result.durationMs = Date.now() - startedAt;
  return result;
}
