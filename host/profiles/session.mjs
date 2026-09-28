import crypto from "node:crypto";
import { HOST_COMMAND_TIMEOUT_MS, HOST_MAX_COMMAND_TIMEOUT_MS, HOST_MAX_OUTPUT_CHARS } from "../defaults.mjs";

// Process and console machinery shared by every profile driver: one-shot
// runs with bounded output and a deadline, persistent framed consoles over a
// spawned process (HostShellSession), and consoles over an interactive
// execution world (HostDirectSession). Raw results use `exitCode`; the kernel
// turns them into public run records.

// Run one spawned process to completion, keeping tails of its output.
export function runSpawnedLine(spawnProcess, { timeoutMs, maxOutputChars } = {}, id = "run") {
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

export function failedRunRecord(id, error) {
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

export function truncateText(value, maxChars = HOST_MAX_OUTPUT_CHARS) {
  const text = String(value);
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(Math.max(0, text.length - maxChars)), truncated: true };
}

export function normalizeOutputChars(maxChars) {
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

export function commandTimeoutError(timeoutMs) {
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

export function normalizeTimeoutMs(timeoutMs) {
  const value = Number(timeoutMs ?? HOST_COMMAND_TIMEOUT_MS);
  if (!Number.isFinite(value) || value <= 0) return HOST_COMMAND_TIMEOUT_MS;
  return Math.min(Math.floor(value), HOST_MAX_COMMAND_TIMEOUT_MS);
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

export class HostShellSession {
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
export class HostDirectSession {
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
