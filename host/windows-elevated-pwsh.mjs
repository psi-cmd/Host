import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import net from "node:net";
import { PassThrough } from "node:stream";

function encodePowerShellCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

function psQuote(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function pipePath(token, channel) {
  return "\\\\.\\pipe\\chatgpt-host-admin-" + token + "-" + channel;
}

function helperScript({ exe, stdinPipe, stdoutPipe, stderrPipe, hostCommandEncoded }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$in = [IO.Pipes.NamedPipeClientStream]::new('.', " + psQuote(stdinPipe.slice(9)) + ", [IO.Pipes.PipeDirection]::In)",
    "$out = [IO.Pipes.NamedPipeClientStream]::new('.', " + psQuote(stdoutPipe.slice(9)) + ", [IO.Pipes.PipeDirection]::Out)",
    "$err = [IO.Pipes.NamedPipeClientStream]::new('.', " + psQuote(stderrPipe.slice(9)) + ", [IO.Pipes.PipeDirection]::Out)",
    "$in.Connect(15000); $out.Connect(15000); $err.Connect(15000)",
    "$psi = [Diagnostics.ProcessStartInfo]::new()",
    "$psi.FileName = " + psQuote(exe),
    "$psi.UseShellExecute = $false; $psi.CreateNoWindow = $true",
    "$psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true",
    "$psi.ArgumentList.Add('-NoLogo'); $psi.ArgumentList.Add('-NoProfile'); $psi.ArgumentList.Add('-ExecutionPolicy'); $psi.ArgumentList.Add('Bypass'); $psi.ArgumentList.Add('-EncodedCommand'); $psi.ArgumentList.Add(" + psQuote(hostCommandEncoded) + ")",
    "$p = [Diagnostics.Process]::new(); $p.StartInfo = $psi; [void]$p.Start()",
    "$a = $in.CopyToAsync($p.StandardInput.BaseStream)",
    "$b = $p.StandardOutput.BaseStream.CopyToAsync($out)",
    "$c = $p.StandardError.BaseStream.CopyToAsync($err)",
    "$exitTask = $p.WaitForExitAsync()",
    "$first = [Threading.Tasks.Task]::WhenAny($a, $exitTask).GetAwaiter().GetResult()",
    "if ([object]::ReferenceEquals($first, $a)) { $a.GetAwaiter().GetResult(); $p.StandardInput.Close() }",
    "$p.WaitForExit(); $b.GetAwaiter().GetResult(); $c.GetAwaiter().GetResult()",
    "$out.Flush(); $err.Flush(); $in.Dispose(); $out.Dispose(); $err.Dispose()",
    "exit $p.ExitCode"
  ].join("\n");
}

function launcherScript(exe, encodedHelper) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$args = @('-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand'," + psQuote(encodedHelper) + ")",
    "$p = Start-Process -FilePath " + psQuote(exe) + " -Verb RunAs -ArgumentList $args -PassThru -Wait",
    "exit $p.ExitCode"
  ].join("\n");
}

export function spawnElevatedPowerShellHost(exe, hostCommandEncoded) {
  if (process.platform !== "win32") throw new Error("windows-pwsh-admin is only available on Windows");
  const token = crypto.randomBytes(12).toString("hex");
  const paths = {
    stdin: pipePath(token, "stdin"),
    stdout: pipePath(token, "stdout"),
    stderr: pipePath(token, "stderr"),
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const proc = new EventEmitter();
  proc.stdin = input; proc.stdout = output; proc.stderr = errorOutput;
  proc.waitingForUac = true;
  proc.killed = false;
  const servers = [];
  const sockets = new Map();
  let launcher = null;
  let closed = false;

  let resolveReady;
  let rejectReady;
  let transportReady = false;
  proc.ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const closeServers = () => { for (const server of servers) { try { server.close(); } catch {} } };
  const fail = (error) => {
    if (closed) return;
    closed = true;
    proc.waitingForUac = false;
    errorOutput.write(String(error?.message || error) + "\n");
    closeServers();
    rejectReady(error);
    proc.emit("error", error);
  };
  const listen = (channel, path) => new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      sockets.set(channel, socket); server.close();
      if (channel === "stdin") input.pipe(socket);
      else if (channel === "stdout") socket.pipe(output);
      else socket.pipe(errorOutput);
      resolve(socket);
    });
    servers.push(server); server.once("error", reject); server.listen(path);
  });

  const ready = Promise.all(Object.entries(paths).map(([channel, path]) => listen(channel, path)));
  Promise.resolve().then(async () => {
    await Promise.all(servers.map((server) => server.listening ? null : new Promise((resolve) => server.once("listening", resolve))));
    const helper = helperScript({ exe, stdinPipe: paths.stdin, stdoutPipe: paths.stdout, stderrPipe: paths.stderr, hostCommandEncoded });
    launcher = spawn(exe, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShellCommand(launcherScript(exe, encodePowerShellCommand(helper)))], {
      stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
      env: { ...process.env, SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows" },
    });
    launcher.stderr.setEncoding("utf8"); launcher.stderr.on("data", (chunk) => errorOutput.write(chunk));
    launcher.once("error", fail);
    launcher.once("exit", (code, signal) => {
      if (closed) return; closed = true; closeServers();
      proc.waitingForUac = false;
      if (!transportReady) {
        rejectReady(new Error("UAC was cancelled or elevated PowerShell exited before connecting to Host."));
      }
      output.end(); errorOutput.end(); proc.emit("exit", code, signal);
    });
    await ready;
    if (closed) return;
    transportReady = true;
    proc.waitingForUac = false;
    resolveReady();
    proc.emit("uac-ready");
  }).catch(fail);

  proc.kill = () => {
    if (closed) return false;
    closed = true;
    proc.killed = true;
    proc.waitingForUac = false;
    if (!transportReady) rejectReady(new Error("Elevated PowerShell startup was cancelled by Host."));
    input.end();
    for (const socket of sockets.values()) socket.destroy();
    closeServers();
    try { launcher?.kill(); } catch {}
    return true;
  };
  return proc;
}
