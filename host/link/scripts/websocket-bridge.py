import base64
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
# Set by connect.sh: the Host's password, if it requires one, and a file that
# keeps the device key from an approved pairing across reconnects.
password = os.environ.get("HOSTLINK_PASSWORD", "")
device_key_file = os.environ.get("HOSTLINK_DEVICE_KEY_FILE", "")
device_key = ""
if device_key_file:
    try:
        with open(device_key_file, "r", encoding="ascii") as handle:
            device_key = handle.read().strip()
    except OSError:
        device_key = ""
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
    "Sec-WebSocket-Protocol: hostlink.v2\r\n"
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
if headers.get("sec-websocket-protocol") != "hostlink.v2":
    raise RuntimeError("HostLink server did not accept hostlink.v2")

pending = bytearray(pending_bytes)
send_lock = threading.Lock()
heartbeat_lock = threading.Lock()
heartbeat_stop = threading.Event()
heartbeat_failed = threading.Event()
outstanding_pings = set()
heartbeat_seconds = float(os.environ.get("HOSTLINK_HEARTBEAT_SECONDS", "30"))

def recv_exact(count):
    while len(pending) < count:
        if heartbeat_failed.is_set():
            raise EOFError()
        # A bounded wait makes reconnect reliable even on platforms where
        # shutdown() in another thread does not interrupt a blocking recv().
        if not (secure and sock.pending()):
            readable, _, _ = select.select([sock], [], [], 1.0)
            if not readable:
                continue
        chunk = sock.recv(max(4096, count - len(pending)))
        if not chunk:
            raise EOFError()
        pending.extend(chunk)
    out = bytes(pending[:count])
    del pending[:count]
    return out

# XORs the payload with the repeating 4-byte mask as one big integer, which
# runs in C instead of a per-byte Python loop.
def apply_mask(payload, mask):
    length = len(payload)
    if not length:
        return b""
    key = (mask * (length // 4 + 1))[:length]
    return (int.from_bytes(payload, "big") ^ int.from_bytes(key, "big")).to_bytes(length, "big")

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
    masked = apply_mask(payload, mask)
    with send_lock:
        sock.sendall(header + mask + masked)

# Returns (opcode, payload) for one whole text (1) or binary (2) message,
# joining fragments, or None when the server closes the connection.
def recv_message():
    opcode_of_message = None
    parts = []
    while True:
        first, second = recv_exact(2)
        fin = bool(first & 0x80)
        opcode = first & 0x0f
        length = second & 0x7f
        if length == 126:
            length = struct.unpack("!H", recv_exact(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", recv_exact(8))[0]
        mask = recv_exact(4) if (second & 0x80) else None
        payload = recv_exact(length)
        if mask:
            payload = apply_mask(payload, mask)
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
            with heartbeat_lock:
                if payload in outstanding_pings:
                    outstanding_pings.clear()
            continue
        if opcode in (1, 2):
            opcode_of_message = opcode
            parts = [payload]
        elif opcode == 0 and opcode_of_message is not None:
            parts.append(payload)
        else:
            raise RuntimeError("unsupported WebSocket opcode %d" % opcode)
        if fin:
            return opcode_of_message, b"".join(parts)

streams = {}
streams_lock = threading.Lock()
file_writes = {}
file_writes_lock = threading.Lock()
cancelled_reads = set()

def send_json(message):
    send_frame(json.dumps(message, separators=(",", ":")).encode("utf-8"), 1)

def send_binary(kind, channel, data):
    send_frame(struct.pack("!BI", kind, channel) + bytes(data), 2)

def send_result(request_id, result=None):
    send_json({"jsonrpc": "2.0", "id": request_id, "result": result or {}})

def send_error(request_id, code, error):
    send_json({"jsonrpc": "2.0", "id": request_id, "error": {"code": int(code), "message": str(error)}})

def read_file(file_id, file_path):
    try:
        size = 0
        with open(file_path, "rb") as handle:
            while True:
                if file_id in cancelled_reads:
                    cancelled_reads.discard(file_id)
                    send_error(file_id, -32800, "cancelled")
                    return
                chunk = handle.read(65536)
                if not chunk:
                    break
                send_binary(2, file_id, chunk)
                size += len(chunk)
        send_result(file_id, {"size": size})
    except FileNotFoundError:
        send_error(file_id, 2, "file not found")
    except Exception as error:
        send_error(file_id, 3, error)

def discard_file_write(state):
    try:
        state["handle"].close()
    except Exception:
        pass
    try:
        os.unlink(state["tmp"])
    except Exception:
        pass

# Commit by atomic replace once exactly `size` bytes have arrived.
def commit_file_write(file_id, state):
    try:
        state["handle"].flush()
        os.fsync(state["handle"].fileno())
        state["handle"].close()
        os.replace(state["tmp"], state["path"])
        send_result(file_id)
    except Exception as error:
        discard_file_write(state)
        send_error(file_id, 3, error)

def open_file_write(file_id, file_path, size):
    try:
        parent = os.path.dirname(file_path) or "."
        os.makedirs(parent, exist_ok=True)
        tmp_path = file_path + ".hostlink." + str(os.getpid()) + "." + str(file_id)
        state = {"path": file_path, "tmp": tmp_path, "handle": open(tmp_path, "wb"), "size": int(size), "received": 0}
    except Exception as error:
        send_error(file_id, 3, error)
        return
    if state["size"] == 0:
        commit_file_write(file_id, state)
        return
    with file_writes_lock:
        file_writes[file_id] = state

def write_file_data(file_id, data):
    with file_writes_lock:
        state = file_writes.get(file_id)
        if state is None:
            return  # finished, failed or cancelled: late data is dropped
        if state["received"] + len(data) > state["size"]:
            file_writes.pop(file_id, None)
            overflow = True
        else:
            overflow = False
    if overflow:
        discard_file_write(state)
        send_error(file_id, 6, "file write received more bytes than declared")
        return
    try:
        state["handle"].write(data)
        state["received"] += len(data)
    except Exception as error:
        with file_writes_lock:
            file_writes.pop(file_id, None)
        discard_file_write(state)
        send_error(file_id, 3, error)
        return
    if state["received"] == state["size"]:
        with file_writes_lock:
            file_writes.pop(file_id, None)
        commit_file_write(file_id, state)

def abort_file_write(file_id, code=None):
    with file_writes_lock:
        state = file_writes.pop(file_id, None)
    if state is None:
        return False
    discard_file_write(state)
    if code is not None:
        send_error(file_id, code, "cancelled")
    return True

def remove_file(file_id, file_path):
    try:
        try:
            os.unlink(file_path)
        except FileNotFoundError:
            pass
        send_result(file_id)
    except Exception as error:
        send_error(file_id, 3, error)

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
            send_binary(1, stream_id, chunk)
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
            send_json({"jsonrpc": "2.0", "method": "shell.exit", "params": {"channel": stream_id, "status": int(status or 0)}})
        except Exception:
            pass

def open_stream(stream_id):
    try:
        with streams_lock:
            if stream_id in streams:
                send_error(stream_id, 5, "shell channel is already open")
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
    except Exception as error:
        send_error(stream_id, 5, error)
        return
    # Answer before any output, so output never precedes the result.
    send_result(stream_id)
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

def handle_binary(payload):
    if len(payload) < 5:
        return
    kind, channel = struct.unpack("!BI", payload[:5])
    data = payload[5:]
    if kind == 2:
        write_file_data(channel, data)
        return
    if kind != 1:
        return
    with streams_lock:
        proc = streams.get(channel)
    if proc is None:
        return
    try:
        proc.stdin.write(data)
        proc.stdin.flush()
    except Exception:
        close_stream(channel)

def handle_message(message):
    method = message.get("method")
    request_id = message.get("id")
    params = message.get("params") or {}
    if method is None:
        if request_id == 1 and message.get("error"):
            print("HostLink refused this profile: %s" % message["error"].get("message"), file=sys.stderr, flush=True)
            raise SystemExit(75)
        result = message.get("result")
        if request_id == 1 and isinstance(result, dict) and result.get("deviceKey") and device_key_file:
            with open(device_key_file, "w", encoding="ascii") as handle:
                handle.write(str(result["deviceKey"]))
        return
    if method == "hostlink.pairing":
        code = str(params.get("code") or "")
        minutes = int(round(float(params.get("expiresInSec") or 600) / 60))
        print("HostLink pairing code for %s: %s" % (profile, code), file=sys.stderr, flush=True)
        print("Approve it on the Host machine within %d minutes: npm run host:approve -- %s" % (minutes, code), file=sys.stderr, flush=True)
        return
    if method == "hostlink.replaced":
        raise SystemExit(75)
    if method == "shell.open":
        open_stream(int(request_id))
        return
    if method == "shell.close":
        close_stream(int(params.get("channel") or 0))
        return
    if method == "file.read":
        threading.Thread(target=read_file, args=(int(request_id), str(params.get("path") or "")), daemon=True).start()
        return
    if method == "file.write":
        open_file_write(int(request_id), str(params.get("path") or ""), int(params.get("size") or 0))
        return
    if method == "file.remove":
        remove_file(int(request_id), str(params.get("path") or ""))
        return
    if method == "$/cancelRequest":
        target = int(params.get("id") or 0)
        if not abort_file_write(target, -32800):
            cancelled_reads.add(target)
        return
    if request_id is not None:
        send_error(request_id, -32601, "unsupported method %s" % method)

def heartbeat_loop():
    while not heartbeat_stop.wait(heartbeat_seconds):
        with heartbeat_lock:
            if len(outstanding_pings) >= 3:
                print("HostLink heartbeat: three unanswered Pings, reconnecting", file=sys.stderr, flush=True)
                break
            token = os.urandom(8)
            outstanding_pings.add(token)
        try:
            send_frame(token, 9)
        except OSError:
            break
    if not heartbeat_stop.is_set():
        heartbeat_failed.set()
        # Unblock recv_exact() so the outer shell retry loop can reconnect.
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

send_json({
    "jsonrpc": "2.0",
    "id": 1,
    "method": "hostlink.hello",
    "params": dict(
        {"profile": profile, "kind": "shell", "shell": "sh", "client": {"name": "connect.sh", "version": "3"}},
        **({"password": password} if password else {}),
        **({"deviceKey": device_key} if device_key else {})
    ),
})
threading.Thread(target=heartbeat_loop, daemon=True).start()
try:
    while True:
        message = recv_message()
        if message is None:
            break
        opcode, payload = message
        if opcode == 2:
            handle_binary(payload)
            continue
        try:
            parsed = json.loads(payload.decode("utf-8"))
        except Exception:
            continue
        if isinstance(parsed, dict) and parsed.get("jsonrpc") == "2.0":
            try:
                handle_message(parsed)
            except SystemExit:
                raise
            except Exception:
                continue
except (OSError, EOFError):
    pass
finally:
    heartbeat_stop.set()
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
