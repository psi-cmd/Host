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
            with heartbeat_lock:
                if payload in outstanding_pings:
                    outstanding_pings.clear()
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

send_frame(("HOSTLINK/1 SHELL %s sh files-v1 single-owner-v1\n" % profile).encode("utf-8"))
threading.Thread(target=heartbeat_loop, daemon=True).start()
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
