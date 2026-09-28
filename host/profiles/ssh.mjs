import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHostLinkFileOps } from "../link-files.mjs";
import { buildPowerShellStdinOneShotCommand, PROFILE_PROTOCOLS } from "./protocols.mjs";

// SSH helpers (host.profiles.helpers.ssh) build flow-local profile adapters:
// one-shot and console processes over ssh, and file operations over scp.

export function normalizeSshHelperInput(input = {}) {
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

export const PROFILE_HELPERS = Object.freeze({
  ssh: Object.freeze({
    bash: createSshBashProfile,
    pwsh: createSshPowerShellProfile,
  }),
});
