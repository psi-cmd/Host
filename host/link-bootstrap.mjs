function shSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function psSingleQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function normalizeWebSocketUrl(value) {
  const url = new URL(String(value));
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`HostLink URL must use http(s) or ws(s), got ${url.protocol}`);
  }
  return url;
}

const PYTHON_WEBSOCKET_BRIDGE = String.raw`import base64
import hashlib
import json
import os
import select
import socket
import ssl
import struct
import subprocess
import signal
import sys
import threading
import time
import urllib.parse

url, profile = sys.argv[1], sys.argv[2]
uri = urllib.parse.urlsplit(url)
secure = uri.scheme == "wss"
host = uri.hostname
port = uri.port or (443 if secure else 80)
path = uri.path or "/"
if uri.query:
    path += "?" + uri.query

sock = socket.create_connection((host, port))
if secure:
    sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)

key = base64.b64encode(os.urandom(16)).decode("ascii")
authority = uri.netloc
request = (
    "GET %s HTTP/1.1\r\n"
    "Host: %s\r\n"
    "Upgrade: websocket\r\n"
    "Connection: Upgrade\r\n"
    "Sec-WebSocket-Key: %s\r\n"
    "Sec-WebSocket-Version: 13\r\n\r\n"
) % (path, authority, key)
sock.sendall(request.encode("ascii"))

header = bytearray()
while b"\r\n\r\n" not in header:
    chunk = sock.recv(4096)
    if not chunk:
        raise RuntimeError("HostLink WebSocket closed during handshake")
    header.extend(chunk)
    if len(header) > 65536:
        raise RuntimeError("HostLink WebSocket response headers are too large")
head, pending_bytes = bytes(header).split(b"\r\n\r\n", 1)
lines = head.decode("iso-8859-1").split("\r\n")
if not lines or " 101 " not in (lines[0] + " "):
    raise RuntimeError("HostLink WebSocket upgrade failed: " + (lines[0] if lines else "empty response"))
headers = {}
for line in lines[1:]:
    if ":" in line:
        name, value = line.split(":", 1)
        headers[name.strip().lower()] = value.strip()
expected = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()).decode("ascii")
if headers.get("sec-websocket-accept") != expected:
    raise RuntimeError("HostLink WebSocket Sec-WebSocket-Accept mismatch")

pending = bytearray(pending_bytes)
send_lock = threading.Lock()

def recv_exact(count):
    while len(pending) < count:
        chunk = sock.recv(max(4096, count - len(pending)))
        if not chunk:
            raise EOFError()
        pending.extend(chunk)
    out = bytes(pending[:count])
    del pending[:count]
    return out

def send_frame(payload, opcode=2):
    payload = bytes(payload)
    mask = os.urandom(4)
    length = len(payload)
    if length < 126:
        header = bytes((0x80 | opcode, 0x80 | length))
    elif length <= 0xffff:
        header = bytes((0x80 | opcode, 0x80 | 126)) + struct.pack("!H", length)
    else:
        header = bytes((0x80 | opcode, 0x80 | 127)) + struct.pack("!Q", length)
    masked = bytes(value ^ mask[index & 3] for index, value in enumerate(payload))
    with send_lock:
        sock.sendall(header + mask + masked)

def recv_payload():
    while True:
        first, second = recv_exact(2)
        opcode = first & 0x0f
        length = second & 0x7f
        if length == 126:
            length = struct.unpack("!H", recv_exact(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", recv_exact(8))[0]
        mask = recv_exact(4) if (second & 0x80) else None
        payload = recv_exact(length)
        if mask:
            payload = bytes(value ^ mask[index & 3] for index, value in enumerate(payload))
        if opcode == 8:
            try:
                send_frame(payload[:125], 8)
            except OSError:
                pass
            return None
        if opcode == 9:
            send_frame(payload[:125], 10)
            continue
        if opcode == 10:
            continue
        if opcode in (0, 1, 2):
            return payload
        raise RuntimeError("unsupported WebSocket opcode %d" % opcode)

streams = {}
streams_lock = threading.Lock()
file_writes = {}
file_writes_lock = threading.Lock()

def send_json(message):
    send_frame((json.dumps(message, separators=(",", ":")) + "\n").encode("utf-8"), 1)

def send_file_result(file_id, status=0, error=None):
    message = {"type": "file.result", "id": file_id, "status": int(status)}
    if error:
        message["error"] = str(error)
    send_json(message)

def read_file(file_id, file_path):
    try:
        with open(file_path, "rb") as handle:
            while True:
                chunk = handle.read(65536)
                if not chunk:
                    break
                send_json({"type": "file.data", "id": file_id, "data": base64.b64encode(chunk).decode("ascii")})
        send_file_result(file_id, 0)
    except FileNotFoundError:
        send_file_result(file_id, 44, "file not found")
    except Exception as error:
        send_file_result(file_id, 1, error)

def open_file_write(file_id, file_path):
    try:
        parent = os.path.dirname(file_path) or "."
        os.makedirs(parent, exist_ok=True)
        tmp_path = file_path + ".hostlink." + str(os.getpid()) + "." + file_id
        handle = open(tmp_path, "wb")
        with file_writes_lock:
            previous = file_writes.pop(file_id, None)
            file_writes[file_id] = (file_path, tmp_path, handle)
        if previous is not None:
            try:
                previous[2].close()
                os.unlink(previous[1])
            except Exception:
                pass
    except Exception as error:
        send_file_result(file_id, 1, error)

def write_file_data(file_id, encoded):
    with file_writes_lock:
        state = file_writes.get(file_id)
    if state is None:
        return
    try:
        state[2].write(base64.b64decode(str(encoded or "")))
    except Exception as error:
        abort_file_write(file_id, error)

def abort_file_write(file_id, error=None):
    with file_writes_lock:
        state = file_writes.pop(file_id, None)
    if state is not None:
        try:
            state[2].close()
        except Exception:
            pass
        try:
            os.unlink(state[1])
        except Exception:
            pass
    if error is not None:
        send_file_result(file_id, 1, error)

def commit_file_write(file_id):
    with file_writes_lock:
        state = file_writes.pop(file_id, None)
    if state is None:
        send_file_result(file_id, 1, "file write is not open")
        return
    file_path, tmp_path, handle = state
    try:
        handle.flush()
        os.fsync(handle.fileno())
        handle.close()
        os.replace(tmp_path, file_path)
        send_file_result(file_id, 0)
    except Exception as error:
        try:
            handle.close()
        except Exception:
            pass
        try:
            os.unlink(tmp_path)
        except Exception:
            pass
        send_file_result(file_id, 1, error)

def remove_file(file_id, file_path):
    try:
        try:
            os.unlink(file_path)
        except FileNotFoundError:
            pass
        send_file_result(file_id, 0)
    except Exception as error:
        send_file_result(file_id, 1, error)

def pump_stream(stream_id, proc):
    status = 1
    group_terminated = False
    try:
        while True:
            if proc.poll() is not None and not group_terminated:
                terminate_process_group(proc)
                group_terminated = True
            readable, _, _ = select.select([proc.stdout], [], [], 0.1)
            if not readable:
                continue
            chunk = os.read(proc.stdout.fileno(), 4096)
            if not chunk: break
            send_json({"type": "stream.data", "id": stream_id, "data": base64.b64encode(chunk).decode("ascii")})
        status = proc.wait()
    except (OSError, EOFError):
        try:
            status = proc.wait(timeout=0.2)
        except Exception:
            status = 1
    finally:
        with streams_lock:
            if streams.get(stream_id) is proc:
                streams.pop(stream_id, None)
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except Exception:
            pass
        try:
            send_json({"type": "stream.exit", "id": stream_id, "status": int(status or 0)})
        except Exception:
            pass

def open_stream(stream_id):
    with streams_lock:
        if stream_id in streams:
            return
        proc = subprocess.Popen(
            ["/bin/sh"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
            start_new_session=True,
        )
        streams[stream_id] = proc
    threading.Thread(target=pump_stream, args=(stream_id, proc), daemon=True).start()

def terminate_process_group(proc):
    try:
        proc.stdin.close()
    except Exception:
        pass
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except Exception:
        try:
            proc.terminate()
        except Exception:
            return

    def group_exists():
        try:
            os.killpg(proc.pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        except Exception:
            return False

    def escalate():
        time.sleep(0.5)
        if not group_exists(): return
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    threading.Thread(target=escalate, daemon=True).start()

def close_stream(stream_id):
    with streams_lock:
        proc = streams.pop(stream_id, None)
    if proc is None:
        return
    terminate_process_group(proc)

def handle_message(message):
    kind = message.get("type")
    if kind == "control.replaced":
        raise SystemExit(75)
    stream_id = str(message.get("id") or "")
    if not stream_id:
        return
    if kind == "file.read":
        threading.Thread(target=read_file, args=(stream_id, str(message.get("path") or "")), daemon=True).start()
        return
    if kind == "file.write.open":
        open_file_write(stream_id, str(message.get("path") or ""))
        return
    if kind == "file.write.data":
        write_file_data(stream_id, message.get("data"))
        return
    if kind == "file.write.commit":
        commit_file_write(stream_id)
        return
    if kind == "file.remove":
        remove_file(stream_id, str(message.get("path") or ""))
        return
    if kind == "stream.open":
        open_stream(stream_id)
        return
    if kind == "stream.end":
        close_stream(stream_id)
        return
    if kind != "stream.data":
        return
    with streams_lock:
        proc = streams.get(stream_id)
    if proc is None:
        return
    try:
        proc.stdin.write(base64.b64decode(str(message.get("data") or "")))
        proc.stdin.flush()
    except Exception as error:
        try:
            send_json({"type": "stream.error", "id": stream_id, "message": str(error)})
        except Exception:
            pass
        close_stream(stream_id)

send_frame(("HOSTLINK/1 SHELL %s sh files-v1 single-owner-v1\n" % profile).encode("utf-8"))
message_buffer = bytearray()
try:
    while True:
        payload = recv_payload()
        if payload is None:
            break
        message_buffer.extend(payload)
        while b"\n" in message_buffer:
            raw, _, tail = message_buffer.partition(b"\n")
            message_buffer = bytearray(tail)
            if not raw.strip():
                continue
            try:
                handle_message(json.loads(raw.decode("utf-8")))
            except Exception:
                continue
except (OSError, EOFError):
    pass
finally:
    with streams_lock:
        stream_ids = list(streams.keys())
    for stream_id in stream_ids:
        close_stream(stream_id)
    with file_writes_lock:
        file_write_ids = list(file_writes.keys())
    for file_id in file_write_ids:
        abort_file_write(file_id)
    try:
        sock.close()
    except OSError:
        pass
`;

function renderNativeHelperCases(nativeHelpers = []) {
  const rows = [];
  for (const helper of nativeHelpers) {
    const target = String(helper?.target || "");
    const url = String(helper?.url || "");
    const sha256 = String(helper?.sha256 || "").toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(target) || !/^https?:\/\//.test(url) || !/^[a-f0-9]{64}$/.test(sha256)) continue;
    rows.push(`    ${target}) NATIVE_URL=${shSingleQuote(url)}; NATIVE_SHA256=${shSingleQuote(sha256)} ;;`);
  }
  return rows.join("\n");
}

export function renderHostLinkShellScript({ url, nativeHelpers = [] }) {
  const target = normalizeWebSocketUrl(url);
  const nativeCases = renderNativeHelperCases(nativeHelpers);
  return `#!/bin/sh
set -eu
PROFILE=\${1:-}
if [ -z "$PROFILE" ]; then
  echo "usage: sh connect.sh <profile-name>" >&2
  exit 2
fi
WS_URL=${shSingleQuote(target.href)}
if command -v python3 >/dev/null 2>&1 && python3 -c 'import sys' >/dev/null 2>&1; then
  HOSTLINK_WS=python3
else
  HOSTLINK_WS=native
fi
if [ "$HOSTLINK_WS" = python3 ]; then
  while :; do
    set +e
    python3 - "$WS_URL" "$PROFILE" <<'HOSTLINK_PY'
${PYTHON_WEBSOCKET_BRIDGE}
HOSTLINK_PY
    HOSTLINK_STATUS=$?
    set -e
    if [ "$HOSTLINK_STATUS" -eq 75 ]; then exit 0; fi
    sleep 1
  done
else
  OS=$(uname -s 2>/dev/null || true)
  ARCH=$(uname -m 2>/dev/null || true)
  case "$OS:$ARCH" in
    Darwin:arm64) NATIVE_TARGET=darwin-arm64 ;;
    Darwin:x86_64) NATIVE_TARGET=darwin-x86_64 ;;
    *)
      echo "HostLink multiplexed shell mode needs Python 3; the zero-runtime native helper is currently available only for macOS" >&2
      exit 127
      ;;
  esac
  NATIVE_URL=
  NATIVE_SHA256=
  case "$NATIVE_TARGET" in
${nativeCases || "    *) ;;"}
  esac
  if [ -z "$NATIVE_URL" ] || [ -z "$NATIVE_SHA256" ]; then
    echo "HostLink native helper $NATIVE_TARGET is not published by this server" >&2
    exit 127
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "HostLink native bootstrap requires curl" >&2
    exit 127
  fi
  TMPBASE=$(mktemp -d "\${TMPDIR:-/tmp}/host-link.XXXXXX")
  NATIVE_BIN="$TMPBASE/hostlink"
  cleanup_native() { rm -rf "$TMPBASE"; }
  trap cleanup_native EXIT HUP INT TERM
  curl -fsSL --retry 2 "$NATIVE_URL" -o "$NATIVE_BIN"
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL_SHA256=$(shasum -a 256 "$NATIVE_BIN" | awk '{print $1}')
  elif command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_SHA256=$(sha256sum "$NATIVE_BIN" | awk '{print $1}')
  else
    echo "HostLink native bootstrap needs shasum or sha256sum" >&2
    exit 127
  fi
  if [ "$ACTUAL_SHA256" != "$NATIVE_SHA256" ]; then
    echo "HostLink native helper checksum mismatch" >&2
    exit 1
  fi
  chmod 700 "$NATIVE_BIN"
  while :; do
    set +e
    "$NATIVE_BIN" "$WS_URL" "$PROFILE"
    HOSTLINK_STATUS=$?
    set -e
    if [ "$HOSTLINK_STATUS" -eq 75 ]; then exit 0; fi
    sleep 1
  done
fi
`;
}

export function renderHostLinkPowerShellScript({ url }) {
  const target = normalizeWebSocketUrl(url);
  return `param(
  [Parameter(Mandatory=$true, Position=0)][string]$Profile
)
$Uri = [Uri]${psSingleQuote(target.href)}
$Utf8 = [Text.UTF8Encoding]::new($false)
$SendLock = [Threading.SemaphoreSlim]::new(1, 1)

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class HostLinkProcessTree {
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const int JobObjectExtendedLimitInformation = 9;

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  public static IntPtr CreateKillOnCloseJob() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(limits, buffer, false);
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)size)) {
        int error = Marshal.GetLastWin32Error();
        CloseHandle(job);
        throw new Win32Exception(error);
      }
    } finally {
      Marshal.FreeHGlobal(buffer);
    }
    return job;
  }

  public static void Assign(IntPtr job, IntPtr process) {
    if (!AssignProcessToJobObject(job, process)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  public static void Close(IntPtr job) {
    if (job != IntPtr.Zero) CloseHandle(job);
  }
}
'@

function Send-HostLinkText([Net.WebSockets.ClientWebSocket]$Socket, [string]$Text) {
  $Bytes = $Utf8.GetBytes($Text)
  $Segment = [ArraySegment[byte]]::new($Bytes)
  $SendLock.Wait()
  try {
    $Socket.SendAsync($Segment, [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).GetAwaiter().GetResult() | Out-Null
  } finally {
    [void]$SendLock.Release()
  }
}

function Send-HostLinkJson([Net.WebSockets.ClientWebSocket]$Socket, $Value) {
  Send-HostLinkText $Socket (($Value | ConvertTo-Json -Compress -Depth 8) + [char]10)
}

function Start-HostLinkRead([IO.Stream]$Stream) {
  $Buffer = [byte[]]::new(4096)
  [pscustomobject]@{
    Buffer = $Buffer
    Task = $Stream.ReadAsync($Buffer, 0, $Buffer.Length)
    Stream = $Stream
  }
}

function New-HostLinkShellState([string]$Id) {
  $Info = [Diagnostics.ProcessStartInfo]::new()
  $Info.FileName = (Get-Process -Id $PID).Path
  $Info.Arguments = '-NoLogo -NoProfile -NoExit -Command -'
  $Info.UseShellExecute = $false
  $Info.CreateNoWindow = $true
  $Info.RedirectStandardInput = $true
  $Info.RedirectStandardOutput = $true
  $Info.RedirectStandardError = $true
  $Process = [Diagnostics.Process]::new()
  $Process.StartInfo = $Info
  $Job = [HostLinkProcessTree]::CreateKillOnCloseJob()
  try {
    [void]$Process.Start()
    [HostLinkProcessTree]::Assign($Job, $Process.Handle)
  } catch {
    try { [HostLinkProcessTree]::Close($Job) } catch {}
    try { if (-not $Process.HasExited) { $Process.Kill() } } catch {}
    try { $Process.Dispose() } catch {}
    throw
  }
  $Process.StandardInput.AutoFlush = $true
  [pscustomobject]@{
    Id = $Id
    Process = $Process
    Job = $Job
    Stdout = Start-HostLinkRead $Process.StandardOutput.BaseStream
    Stderr = Start-HostLinkRead $Process.StandardError.BaseStream
    StdoutClosed = $false
    StderrClosed = $false
  }
}

function Stop-HostLinkShellState($State) {
  if (-not $State) { return }
  try { $State.Process.StandardInput.Close() } catch {}
  Close-HostLinkShellJob $State
  try { if (-not $State.Process.HasExited) { $State.Process.Kill() } } catch {}
  try { $State.Process.Dispose() } catch {}
}

function Close-HostLinkShellJob($State) {
  if (-not $State) { return }
  try {
    if ($State.Job -ne [IntPtr]::Zero) {
      [HostLinkProcessTree]::Close($State.Job)
      $State.Job = [IntPtr]::Zero
    }
  } catch {}
}

function Pump-HostLinkRead([Net.WebSockets.ClientWebSocket]$Socket, [string]$Id, $State, [string]$Name) {
  $Read = $State.$Name
  $ClosedName = $Name + 'Closed'
  if ($State.$ClosedName -or -not $Read.Task.IsCompleted) { return }
  try { $Count = [int]$Read.Task.GetAwaiter().GetResult() } catch { $Count = 0 }
  if ($Count -le 0) {
    $State.$ClosedName = $true
    return
  }
  $Bytes = [byte[]]::new($Count)
  [Array]::Copy($Read.Buffer, $Bytes, $Count)
  Send-HostLinkJson $Socket @{ type = 'stream.data'; id = $Id; data = [Convert]::ToBase64String($Bytes) }
  $State.$Name = Start-HostLinkRead $Read.Stream
}

function Send-HostLinkFileResult([Net.WebSockets.ClientWebSocket]$Socket, [string]$Id, [int]$Status, [string]$ErrorText = '') {
  $Message = @{ type = 'file.result'; id = $Id; status = $Status }
  if ($ErrorText) { $Message.error = $ErrorText }
  Send-HostLinkJson $Socket $Message
}

function New-HostLinkFileReadState([Net.WebSockets.ClientWebSocket]$Socket, [string]$Id, [string]$Path) {
  try {
    if (-not [IO.File]::Exists($Path)) {
      Send-HostLinkFileResult $Socket $Id 44 'file not found'
      return $null
    }
    $Stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    $Buffer = [byte[]]::new(65536)
    [pscustomobject]@{
      Id = $Id
      Stream = $Stream
      Buffer = $Buffer
      Task = $Stream.ReadAsync($Buffer, 0, $Buffer.Length)
    }
  } catch {
    Send-HostLinkFileResult $Socket $Id 1 ([string]$_)
    return $null
  }
}

function Pump-HostLinkFileRead([Net.WebSockets.ClientWebSocket]$Socket, $State) {
  if (-not $State.Task.IsCompleted) { return $false }
  try { $Count = [int]$State.Task.GetAwaiter().GetResult() } catch {
    try { $State.Stream.Dispose() } catch {}
    Send-HostLinkFileResult $Socket $State.Id 1 ([string]$_)
    return $true
  }
  if ($Count -le 0) {
    try { $State.Stream.Dispose() } catch {}
    Send-HostLinkFileResult $Socket $State.Id 0
    return $true
  }
  $Bytes = [byte[]]::new($Count)
  [Array]::Copy($State.Buffer, $Bytes, $Count)
  Send-HostLinkJson $Socket @{ type = 'file.data'; id = $State.Id; data = [Convert]::ToBase64String($Bytes) }
  $State.Buffer = [byte[]]::new(65536)
  $State.Task = $State.Stream.ReadAsync($State.Buffer, 0, $State.Buffer.Length)
  return $false
}

function New-HostLinkFileWriteState([Net.WebSockets.ClientWebSocket]$Socket, [string]$Id, [string]$Path) {
  try {
    $Directory = [IO.Path]::GetDirectoryName($Path)
    if ($Directory) { [IO.Directory]::CreateDirectory($Directory) | Out-Null }
    $Temp = $Path + '.hostlink.' + $PID + '.' + $Id
    $Stream = [IO.File]::Open($Temp, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
    [pscustomobject]@{ Id = $Id; Path = $Path; Temp = $Temp; Stream = $Stream }
  } catch {
    Send-HostLinkFileResult $Socket $Id 1 ([string]$_)
    return $null
  }
}

function Stop-HostLinkFileWriteState($State) {
  if (-not $State) { return }
  try { $State.Stream.Dispose() } catch {}
  try { Remove-Item -LiteralPath $State.Temp -Force -ErrorAction SilentlyContinue } catch {}
}

$PermanentExit = $false
while ($true) {
  $Socket = [Net.WebSockets.ClientWebSocket]::new()
  $Streams = @{}
  $FileReads = @{}
  $FileWrites = @{}
  try {
    [void]$Socket.ConnectAsync($Uri, [Threading.CancellationToken]::None).GetAwaiter().GetResult()
    Send-HostLinkText $Socket ("HOSTLINK/1 SHELL $Profile pwsh files-v1 single-owner-v1" + [char]10)
    $ReceiveBuffer = [byte[]]::new(65536)
    $ReceiveTask = $Socket.ReceiveAsync([ArraySegment[byte]]::new($ReceiveBuffer), [Threading.CancellationToken]::None)
    $Pending = ""
    while ($Socket.State -eq [Net.WebSockets.WebSocketState]::Open) {
      if ($ReceiveTask.IsCompleted) {
        $Result = $ReceiveTask.GetAwaiter().GetResult()
        if ($Result.MessageType -eq [Net.WebSockets.WebSocketMessageType]::Close) { break }
        if ($Result.Count -gt 0) { $Pending += $Utf8.GetString($ReceiveBuffer, 0, $Result.Count) }
        $ReceiveBuffer = [byte[]]::new(65536)
        $ReceiveTask = $Socket.ReceiveAsync([ArraySegment[byte]]::new($ReceiveBuffer), [Threading.CancellationToken]::None)
        while (($Nl = $Pending.IndexOf([char]10)) -ge 0) {
          $Line = $Pending.Substring(0, $Nl).TrimEnd([char]13)
          $Pending = $Pending.Substring($Nl + 1)
          if ($Line.Length -eq 0) { continue }
          try { $Message = $Line | ConvertFrom-Json } catch { continue }
          if ($Message.type -eq 'control.replaced') {
            $PermanentExit = $true
            break
          }
          $Id = [string]$Message.id
          if ([string]::IsNullOrWhiteSpace($Id)) { continue }
          if ($Message.type -eq 'file.read') {
            if (-not $FileReads.ContainsKey($Id)) {
              $State = New-HostLinkFileReadState $Socket $Id ([string]$Message.path)
              if ($State) { $FileReads[$Id] = $State }
            }
            continue
          }
          if ($Message.type -eq 'file.write.open') {
            if ($FileWrites.ContainsKey($Id)) {
              Stop-HostLinkFileWriteState $FileWrites[$Id]
              $FileWrites.Remove($Id)
            }
            $State = New-HostLinkFileWriteState $Socket $Id ([string]$Message.path)
            if ($State) { $FileWrites[$Id] = $State }
            continue
          }
          if ($Message.type -eq 'file.write.data') {
            if ($FileWrites.ContainsKey($Id)) {
              try {
                $Bytes = [Convert]::FromBase64String([string]$Message.data)
                $FileWrites[$Id].Stream.Write($Bytes, 0, $Bytes.Length)
              } catch {
                $State = $FileWrites[$Id]
                $FileWrites.Remove($Id)
                Stop-HostLinkFileWriteState $State
                Send-HostLinkFileResult $Socket $Id 1 ([string]$_)
              }
            }
            continue
          }
          if ($Message.type -eq 'file.write.commit') {
            if (-not $FileWrites.ContainsKey($Id)) {
              Send-HostLinkFileResult $Socket $Id 1 'file write is not open'
              continue
            }
            $State = $FileWrites[$Id]
            $FileWrites.Remove($Id)
            try {
              $State.Stream.Flush()
              $State.Stream.Dispose()
              Move-Item -LiteralPath $State.Temp -Destination $State.Path -Force
              Send-HostLinkFileResult $Socket $Id 0
            } catch {
              Stop-HostLinkFileWriteState $State
              Send-HostLinkFileResult $Socket $Id 1 ([string]$_)
            }
            continue
          }
          if ($Message.type -eq 'file.remove') {
            try {
              if (Test-Path -LiteralPath ([string]$Message.path)) { Remove-Item -LiteralPath ([string]$Message.path) -Force }
              Send-HostLinkFileResult $Socket $Id 0
            } catch {
              Send-HostLinkFileResult $Socket $Id 1 ([string]$_)
            }
            continue
          }
          if ($Message.type -eq 'stream.open') {
            if (-not $Streams.ContainsKey($Id)) { $Streams[$Id] = New-HostLinkShellState $Id }
            continue
          }
          if ($Message.type -eq 'stream.end') {
            if ($Streams.ContainsKey($Id)) {
              Stop-HostLinkShellState $Streams[$Id]
              $Streams.Remove($Id)
            }
            continue
          }
          if ($Message.type -eq 'stream.data' -and $Streams.ContainsKey($Id)) {
            try {
              $Bytes = [Convert]::FromBase64String([string]$Message.data)
              $InputStream = $Streams[$Id].Process.StandardInput.BaseStream
              $InputStream.Write($Bytes, 0, $Bytes.Length)
              $InputStream.Flush()
            } catch {
              Send-HostLinkJson $Socket @{ type = 'stream.error'; id = $Id; message = [string]$_ }
              Stop-HostLinkShellState $Streams[$Id]
              $Streams.Remove($Id)
            }
          }
        }
        if ($PermanentExit) { break }
      }

      foreach ($Id in @($Streams.Keys)) {
        if (-not $Streams.ContainsKey($Id)) { continue }
        $State = $Streams[$Id]
        Pump-HostLinkRead $Socket $Id $State 'Stdout'
        Pump-HostLinkRead $Socket $Id $State 'Stderr'
        if ($State.Process.HasExited) { Close-HostLinkShellJob $State }
        if ($State.Process.HasExited -and $State.StdoutClosed -and $State.StderrClosed) {
          Send-HostLinkJson $Socket @{ type = 'stream.exit'; id = $Id; status = [int]$State.Process.ExitCode }
          $Streams.Remove($Id)
          Stop-HostLinkShellState $State
        }
      }
      foreach ($Id in @($FileReads.Keys)) {
        if (-not $FileReads.ContainsKey($Id)) { continue }
        if (Pump-HostLinkFileRead $Socket $FileReads[$Id]) { $FileReads.Remove($Id) }
      }
      Start-Sleep -Milliseconds 5
    }
  } catch {
    if (-not $PermanentExit) { Start-Sleep -Seconds 1 }
  } finally {
    foreach ($Id in @($Streams.Keys)) { Stop-HostLinkShellState $Streams[$Id] }
    $Streams.Clear()
    foreach ($Id in @($FileReads.Keys)) { try { $FileReads[$Id].Stream.Dispose() } catch {} }
    $FileReads.Clear()
    foreach ($Id in @($FileWrites.Keys)) { Stop-HostLinkFileWriteState $FileWrites[$Id] }
    $FileWrites.Clear()
    $Socket.Dispose()
  }
  if ($PermanentExit) { break }
}
`;
}

export function renderHostLinkCmdScript({ powershellUrl }) {
  const escaped = String(powershellUrl).replaceAll("%", "%%");
  return `@echo off\r\nif "%~1"=="" (\r\n  echo usage: connect.cmd ^<profile-name^> 1>&2\r\n  exit /b 2\r\n)\r\nset "HOSTLINK_PS1=%TEMP%\\host-link-connect-%RANDOM%.ps1"\r\npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -UseBasicParsing '${escaped}' -OutFile $env:HOSTLINK_PS1" || exit /b 1\r\npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%HOSTLINK_PS1%" "%~1"\r\nset "HOSTLINK_STATUS=%ERRORLEVEL%"\r\ndel /q "%HOSTLINK_PS1%" >nul 2>nul\r\nexit /b %HOSTLINK_STATUS%\r\n`;
}
