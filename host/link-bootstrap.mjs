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
import os
import socket
import ssl
import struct
import subprocess
import sys
import threading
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

proc = subprocess.Popen(["/bin/sh"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0)
send_frame(("HOSTLINK/1 CONNECT %s sh\n" % profile).encode("utf-8"))

def shell_to_websocket():
    try:
        while True:
            chunk = proc.stdout.read(4096)
            if not chunk:
                break
            send_frame(chunk)
    except (OSError, EOFError):
        pass
    finally:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

thread = threading.Thread(target=shell_to_websocket, daemon=True)
thread.start()
try:
    while True:
        payload = recv_payload()
        if payload is None:
            break
        if payload:
            proc.stdin.write(payload)
            proc.stdin.flush()
except (OSError, EOFError):
    pass
finally:
    try:
        proc.stdin.close()
    except Exception:
        pass
    try:
        proc.terminate()
    except Exception:
        pass
    try:
        proc.wait(timeout=1)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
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
    if (!/^[a-z0-9-]+$/.test(target) || !/^https?:\/\//.test(url) || !/^[a-f0-9]{64}$/.test(sha256)) continue;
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
if command -v websocat >/dev/null 2>&1; then
  HOSTLINK_WS=websocat
elif command -v python3 >/dev/null 2>&1; then
  HOSTLINK_WS=python3
else
  HOSTLINK_WS=native
fi
if [ "$HOSTLINK_WS" = websocat ]; then
  TMPBASE=\${TMPDIR:-/tmp}/host-link-$$
  FIFO=$TMPBASE.fifo
  cleanup() { rm -f "$FIFO"; }
  trap cleanup EXIT HUP INT TERM
  while :; do
    rm -f "$FIFO"
    mkfifo "$FIFO"
    { printf 'HOSTLINK/1 CONNECT %s sh\n' "$PROFILE"; /bin/sh <"$FIFO" 2>&1; } | websocat -b "$WS_URL" >"$FIFO" || true
    rm -f "$FIFO"
    sleep 1
  done
elif [ "$HOSTLINK_WS" = python3 ]; then
  while :; do
    python3 - "$WS_URL" "$PROFILE" <<'HOSTLINK_PY' || true
${PYTHON_WEBSOCKET_BRIDGE}
HOSTLINK_PY
    sleep 1
  done
else
  OS=$(uname -s 2>/dev/null || true)
  ARCH=$(uname -m 2>/dev/null || true)
  case "$OS:$ARCH" in
    Darwin:arm64) NATIVE_TARGET=darwin-arm64 ;;
    Darwin:x86_64) NATIVE_TARGET=darwin-x86_64 ;;
    *)
      echo "HostLink needs websocat or Python 3; no native helper is available for $OS/$ARCH" >&2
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
    "$NATIVE_BIN" "$WS_URL" "$PROFILE" || true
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

function Send-HostLinkText([Net.WebSockets.ClientWebSocket]$Socket, [string]$Text) {
  $Bytes = $Utf8.GetBytes($Text)
  $Segment = [ArraySegment[byte]]::new($Bytes)
  $Socket.SendAsync($Segment, [Net.WebSockets.WebSocketMessageType]::Binary, $true, [Threading.CancellationToken]::None).GetAwaiter().GetResult() | Out-Null
}

while ($true) {
  $Socket = [Net.WebSockets.ClientWebSocket]::new()
  try {
    $Socket.ConnectAsync($Uri, [Threading.CancellationToken]::None).GetAwaiter().GetResult()
    Send-HostLinkText $Socket ("HOSTLINK/1 CONNECT $Profile pwsh" + [char]10)
    $Buffer = [byte[]]::new(65536)
    $Pending = ""
    while ($Socket.State -eq [Net.WebSockets.WebSocketState]::Open) {
      $Chunk = [ArraySegment[byte]]::new($Buffer)
      $Result = $Socket.ReceiveAsync($Chunk, [Threading.CancellationToken]::None).GetAwaiter().GetResult()
      if ($Result.MessageType -eq [Net.WebSockets.WebSocketMessageType]::Close) { break }
      if ($Result.Count -gt 0) { $Pending += $Utf8.GetString($Buffer, 0, $Result.Count) }
      while (($Nl = $Pending.IndexOf([char]10)) -ge 0) {
        $Line = $Pending.Substring(0, $Nl).TrimEnd([char]13)
        $Pending = $Pending.Substring($Nl + 1)
        if ($Line.Length -eq 0) { continue }
        try {
          $Items = & ([ScriptBlock]::Create($Line)) *>&1
          foreach ($Item in $Items) { Send-HostLinkText $Socket (([string]$Item) + [char]10) }
        } catch {
          Send-HostLinkText $Socket (([string]$_) + [char]10)
        }
      }
    }
  } catch {
    Start-Sleep -Seconds 1
  } finally {
    $Socket.Dispose()
  }
}
`;
}

export function renderHostLinkCmdScript({ powershellUrl }) {
  const escaped = String(powershellUrl).replaceAll("%", "%%");
  return `@echo off\r\nif "%~1"=="" (\r\n  echo usage: connect.cmd ^<profile-name^> 1>&2\r\n  exit /b 2\r\n)\r\nset "HOSTLINK_PS1=%TEMP%\\host-link-connect-%RANDOM%.ps1"\r\npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -UseBasicParsing '${escaped}' -OutFile $env:HOSTLINK_PS1" || exit /b 1\r\npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%HOSTLINK_PS1%" "%~1"\r\nset "HOSTLINK_STATUS=%ERRORLEVEL%"\r\ndel /q "%HOSTLINK_PS1%" >nul 2>nul\r\nexit /b %HOSTLINK_STATUS%\r\n`;
}
