import { spawn } from "node:child_process";
import { listHostEnvironments, localProfileName, resolveHostEnvironment } from "../environments.mjs";
import { encodePowerShellCommand } from "../shell-quote.mjs";
import { spawnElevatedPowerShellHost } from "./windows-admin-pwsh.mjs";
import {
  buildBashInitCwdCommand,
  buildBashRunScript,
  buildPowerShellInitCwdCommand,
  buildPowerShellRunScript,
  buildWindowsPowerShellHostCommand,
  defaultEndRegex,
  wrapBashCommandWithCwd,
  wrapPowerShellCommandWithCwd,
} from "./protocols.mjs";
import { HostShellSession, runSpawnedLine } from "./session.mjs";

// The local driver covers native Bash, Windows shells and WSL distributions.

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

const PROCESS_OPTIONS = Object.freeze({
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

function spawnBashHost(profile, oneShot = false) {
  // Native shells inherit the service environment. A login shell can reset
  // PATH or emit profile output before the first console frame.
  const flags = profile.runtime === "posix-bash" ? ["--noprofile", "--norc"] : ["--login"];
  if (oneShot) flags.push("-s");
  return spawn(profile.exe, flags, {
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

function spawnBashOneShot(profile, command) {
  const proc = spawnBashHost(profile, true);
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

const nativeBashStrategy = Object.freeze({
  wrapCommandWithCwd: wrapBashCommandWithCwd,
  buildInitCwdCommand: buildBashInitCwdCommand,
  buildRunScript: buildBashRunScript,
  spawnPersistent: spawnBashHost,
  spawnOneShot: spawnBashOneShot,
});

const RUNTIME_PROFILE_STRATEGIES = Object.freeze({
  "posix-bash": nativeBashStrategy,
  "windows-bash": nativeBashStrategy,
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

function localStrategy(target) {
  const strategy = RUNTIME_PROFILE_STRATEGIES[target?.runtime];
  if (!strategy) throw new Error(`profile ${JSON.stringify(target?.on || "")} has no runtime strategy`);
  return { ...strategy, endRegex: defaultEndRegex };
}

const LOCAL_PUBLIC_CAPABILITIES = Object.freeze(["run", "console", "files", "workspace"]);

const ADMIN_PROFILE = "windows-pwsh-admin";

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

export function localProfileInfo(item) {
  return {
    ...item,
    dynamic: false,
    capabilities: item.on === ADMIN_PROFILE ? ["console"] : [...LOCAL_PUBLIC_CAPABILITIES],
  };
}

// windows-pwsh-admin is console-only, runs
// commands only from raw bang cells, and keeps one console per flow so a
// pending UAC prompt can be reclaimed.
export function localProfileDriver(name) {
  const on = localProfileName(name);
  const admin = on === ADMIN_PROFILE;
  return Object.freeze({
    on,
    get info() {
      const item = listHostEnvironments().find((row) => row.on === on);
      return item ? localProfileInfo(item) : null;
    },
    // "workspace" only lets the admin console start in the flow's workspace;
    // Host file APIs are not offered because they would run unelevated.
    capabilities: new Set(admin ? ["console", "workspace"] : LOCAL_PUBLIC_CAPABILITIES),
    rawBangOnly: admin,
    rawBangHint: admin ? ADMIN_PWSH_BANG_HINT : null,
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
