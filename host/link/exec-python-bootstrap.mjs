import { PYTHON_VALUE_SERIALIZER } from "../python-value-serializer.mjs";
import { HOST_LINK_MAX_MESSAGE_BYTES, HOST_LINK_SUBPROTOCOL } from "./rpc.mjs";

function pythonString(value) {
  return JSON.stringify(String(value));
}

export function renderHostLinkPythonExecBootstrap({ url, profile, reconnectMs = 1000, askPassword = false, localToken = "" } = {}) {
  const targetUrl = String(url || "");
  const targetProfile = String(profile || "").trim().toLowerCase();
  if (!targetUrl) throw new Error("Python execution bootstrap requires a WebSocket URL");
  if (!/^[a-z][a-z0-9-]*$/.test(targetProfile)) {
    throw new Error("Python execution bootstrap profile must be lowercase letters, digits, and hyphens");
  }
  const retry = Math.max(250, Number(reconnectMs) || 1000);
  const source = `import ast as _host_ast
import base64 as _host_base64
import hashlib as _host_hashlib
import io as _host_io
import json as _host_json
import math as _host_math
import os as _host_os
import socket as _host_socket
import ssl as _host_ssl
import struct as _host_struct
import sys as _host_sys
import threading as _host_threading
import time as _host_time
import traceback as _host_traceback
import urllib.parse as _host_urlparse
import contextlib as _host_contextlib

_host_url = ${pythonString(targetUrl)}
_host_profile = ${pythonString(targetProfile)}
_host_retry = ${Math.floor(retry)} / 1000.0
_host_globals = globals()
_host_locals = locals()
_host_dispatch = _host_locals.get("__hostlink_dispatch__", _host_globals.get("__hostlink_dispatch__"))
# HostLink authentication: a password when the Host requires one (HOSTLINK_PASSWORD
# skips the prompt), or a pairing code to approve on the Host; the device key it
# returns lets reconnects skip pairing while this interpreter lives.
_host_password = ${askPassword ? `_host_os.environ.get("HOSTLINK_PASSWORD") or __import__("getpass").getpass("HostLink password for profile %s: " % _host_profile)` : `""`}
# Present only when this bootstrap was fetched with the local token.
_host_local_token = ${JSON.stringify(String(localToken || ""))}
${PYTHON_VALUE_SERIALIZER}
class _HostThreadStream:
    _hostlink_thread_router = True

    def __init__(self, base):
        self.base = base
        self.local = _host_threading.local()

    def write(self, text):
        return getattr(self.local, "target", self.base).write(text)

    def flush(self):
        return getattr(self.local, "target", self.base).flush()

    def __getattr__(self, name):
        return getattr(self.base, name)

    @_host_contextlib.contextmanager
    def capture(self, target):
        had_previous = hasattr(self.local, "target")
        previous = getattr(self.local, "target", None)
        self.local.target = target
        try:
            yield
        finally:
            if had_previous:
                self.local.target = previous
            else:
                try:
                    del self.local.target
                except AttributeError:
                    pass


_host_stdout_router = _host_sys.stdout if getattr(_host_sys.stdout, "_hostlink_thread_router", False) else _HostThreadStream(_host_sys.stdout)
_host_stderr_router = _host_sys.stderr if getattr(_host_sys.stderr, "_hostlink_thread_router", False) else _HostThreadStream(_host_sys.stderr)
_host_sys.stdout = _host_stdout_router
_host_sys.stderr = _host_stderr_router


def _host_eval_source(source):
    tree = _host_ast.parse(source, filename="<hostlink>", mode="exec")
    value = None
    if tree.body and isinstance(tree.body[-1], _host_ast.Expr):
        prefix = _host_ast.Module(body=tree.body[:-1], type_ignores=[])
        expression = _host_ast.Expression(body=tree.body[-1].value)
        if prefix.body:
            exec(compile(prefix, "<hostlink>", "exec"), _host_globals, _host_locals)
        value = eval(compile(expression, "<hostlink>", "eval"), _host_globals, _host_locals)
    else:
        exec(compile(tree, "<hostlink>", "exec"), _host_globals, _host_locals)
    return value


class _HostWebSocket:
    def __init__(self, url):
        self.url = url
        self.sock = None
        self.buffer = bytearray()
        self.send_lock = _host_threading.Lock()

    def connect(self):
        parsed = _host_urlparse.urlsplit(self.url)
        if parsed.scheme not in ("ws", "wss"):
            raise ValueError("HostLink Python bootstrap requires ws:// or wss://")
        host = parsed.hostname
        port = parsed.port or (443 if parsed.scheme == "wss" else 80)
        sock = _host_socket.create_connection((host, port), timeout=15)
        if parsed.scheme == "wss":
            sock = _host_ssl.create_default_context().wrap_socket(sock, server_hostname=host)
        sock.settimeout(None)
        key = _host_base64.b64encode(_host_os.urandom(16)).decode("ascii")
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query
        host_header = host if port in (80, 443) else "%s:%d" % (host, port)
        request = (
            "GET %s HTTP/1.1\\r\\n" % path
            + "Host: %s\\r\\n" % host_header
            + "Upgrade: websocket\\r\\n"
            + "Connection: Upgrade\\r\\n"
            + "Sec-WebSocket-Key: %s\\r\\n" % key
            + "Sec-WebSocket-Protocol: ${HOST_LINK_SUBPROTOCOL}\\r\\n"
            + "Sec-WebSocket-Version: 13\\r\\n\\r\\n"
        ).encode("ascii")
        sock.sendall(request)
        response = bytearray()
        while b"\\r\\n\\r\\n" not in response:
            chunk = sock.recv(4096)
            if not chunk:
                raise ConnectionError("HostLink WebSocket closed during handshake")
            response.extend(chunk)
            if len(response) > 65536:
                raise ConnectionError("HostLink WebSocket handshake response is too large")
        head, rest = bytes(response).split(b"\\r\\n\\r\\n", 1)
        lines = head.decode("iso-8859-1").split("\\r\\n")
        if not lines or " 101 " not in (" " + lines[0] + " "):
            raise ConnectionError("HostLink WebSocket upgrade failed: " + (lines[0] if lines else "empty response"))
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                name, value = line.split(":", 1)
                headers[name.strip().lower()] = value.strip()
        expected = _host_base64.b64encode(_host_hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()).decode("ascii")
        if headers.get("sec-websocket-accept") != expected:
            raise ConnectionError("HostLink WebSocket accept key mismatch")
        if headers.get("sec-websocket-protocol") != "${HOST_LINK_SUBPROTOCOL}":
            raise ConnectionError("HostLink server did not accept ${HOST_LINK_SUBPROTOCOL}")
        self.sock = sock
        self.buffer = bytearray(rest)
        return self

    def close(self):
        sock, self.sock = self.sock, None
        if sock is None:
            return
        try:
            self.send_frame(0x8, b"")
        except BaseException:
            pass
        try:
            sock.shutdown(_host_socket.SHUT_RDWR)
        except BaseException:
            pass
        try:
            sock.close()
        except BaseException:
            pass

    def _read_exact(self, size):
        while len(self.buffer) < size:
            if self.sock is None:
                raise ConnectionError("HostLink WebSocket is closed")
            chunk = self.sock.recv(max(4096, size - len(self.buffer)))
            if not chunk:
                raise ConnectionError("HostLink WebSocket closed")
            self.buffer.extend(chunk)
        data = bytes(self.buffer[:size])
        del self.buffer[:size]
        return data

    def send_frame(self, opcode, payload):
        if self.sock is None:
            raise ConnectionError("HostLink WebSocket is closed")
        payload = bytes(payload)
        mask = _host_os.urandom(4)
        length = len(payload)
        if length < 126:
            header = bytes((0x80 | opcode, 0x80 | length))
        elif length <= 0xFFFF:
            header = bytes((0x80 | opcode, 0x80 | 126)) + _host_struct.pack("!H", length)
        else:
            header = bytes((0x80 | opcode, 0x80 | 127)) + _host_struct.pack("!Q", length)
        masked = bytes(byte ^ mask[index & 3] for index, byte in enumerate(payload))
        with self.send_lock:
            self.sock.sendall(header + mask + masked)

    def send_text(self, text):
        self.send_frame(0x1, text.encode("utf-8"))

    def recv(self):
        while True:
            first, second = self._read_exact(2)
            opcode = first & 0x0F
            length = second & 0x7F
            masked = bool(second & 0x80)
            if length == 126:
                length = _host_struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = _host_struct.unpack("!Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            payload = bytearray(self._read_exact(length))
            if mask is not None:
                for index in range(len(payload)):
                    payload[index] ^= mask[index & 3]
            payload = bytes(payload)
            if opcode == 0x8:
                raise ConnectionError("HostLink WebSocket closed")
            if opcode == 0x9:
                self.send_frame(0xA, payload[:125])
                continue
            if opcode == 0xA:
                continue
            if opcode in (0x1, 0x2):
                return payload


class _HostLinkPythonHandle:
    def __init__(self):
        self.profile = _host_profile
        self.language = "python"
        self.globals = _host_globals
        self.locals = _host_locals
        self._socket = None
        self.last_error = None
        self.execution_mode = "dispatcher" if callable(_host_dispatch) else "concurrent-worker-threads"
        self._stopped = _host_threading.Event()
        self._device_key = ""
        self.pairing_code = None
        self._thread = _host_threading.Thread(target=self._run, name="HostLink-%s" % _host_profile, daemon=True)
        self._thread.start()

    @property
    def connected(self):
        return self._socket is not None

    @property
    def execution_thread(self):
        return self._thread

    def register_serializer(self, object_type, serializer):
        _host_register_serializer(object_type, serializer)

    def close(self):
        self._stopped.set()
        socket = self._socket
        if socket is not None:
            socket.close()

    def _send(self, socket, message):
        # A response goes back on the socket that carried its request. If that
        # socket has closed, sending fails and the response is dropped.
        text = _host_json.dumps(message, ensure_ascii=False, separators=(",", ":"))
        if len(text.encode("utf-8")) > ${HOST_LINK_MAX_MESSAGE_BYTES}:
            raise ValueError("HostLink result exceeds the message size limit; reduce the image size or return a file path")
        socket.send_text(text)

    def _execute(self, socket, request_id, params):
        source = str((params or {}).get("source") or "")
        stdout = _host_io.StringIO()
        stderr = _host_io.StringIO()
        try:
            try:
                with _host_stdout_router.capture(stdout), _host_stderr_router.capture(stderr):
                    value = _host_eval_source(source)
                    wire = _host_wire(value)
                text = stdout.getvalue()
                if value is not None and not text:
                    display = _host_display_wire(wire)
                    text = _host_safe_repr(display if display != wire else value) + "\\n"
                message = {"jsonrpc": "2.0", "id": request_id, "result": {"stdout": text, "stderr": stderr.getvalue(), "value": wire}}
                self._send(socket, message)
            except BaseException as error:
                trace = _host_traceback.format_exc()
                self._send(socket, {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {
                        "code": 1,
                        "message": str(error),
                        "data": {
                            "stdout": stdout.getvalue(),
                            "stderr": stderr.getvalue() + trace,
                            "error": {"name": type(error).__name__, "message": str(error), "stack": trace},
                        },
                    },
                })
        except BaseException:
            pass

    def _serve(self, socket):
        socket.send_text(_host_json.dumps({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "hostlink.hello",
            "params": dict(
                {"profile": _host_profile, "kind": "exec", "language": "python", "client": {"name": "exec.py", "version": "3"}},
                **({"password": _host_password} if _host_password else {}),
                **({"localToken": _host_local_token} if _host_local_token else {}),
                **({"deviceKey": self._device_key} if self._device_key else {})
            ),
        }))
        while not self._stopped.is_set():
            raw = socket.recv()
            try:
                message = _host_json.loads(raw.decode("utf-8"))
            except BaseException:
                continue
            if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
                continue
            method = message.get("method")
            request_id = message.get("id")
            if method == "exec.run" and request_id is not None:
                params = message.get("params") or {}
                if callable(_host_dispatch):
                    _host_dispatch(lambda s=socket, i=request_id, p=params: self._execute(s, i, p))
                else:
                    _host_threading.Thread(
                        target=self._execute,
                        args=(socket, request_id, params),
                        name="HostLink-%s-exec-%s" % (_host_profile, request_id),
                        daemon=True,
                    ).start()
            elif method == "hostlink.pairing":
                params = message.get("params") or {}
                self.pairing_code = str(params.get("code") or "")
                minutes = int(round(float(params.get("expiresInSec") or 600) / 60))
                _host_sys.__stderr__.write(
                    "HostLink pairing code for %s: %s\\nApprove it on the Host machine within %d minutes: npm run host:approve -- %s\\n"
                    % (_host_profile, self.pairing_code, minutes, self.pairing_code)
                )
                _host_sys.__stderr__.flush()
            elif method is None and request_id == 1 and isinstance(message.get("result"), dict):
                self.pairing_code = None
                if message["result"].get("deviceKey"):
                    self._device_key = str(message["result"]["deviceKey"])
            elif method == "hostlink.replaced":
                # A newer connection owns this profile name: stop for good.
                self.last_error = "replaced by a newer HostLink connection"
                self._stopped.set()
                return
            elif method is not None and request_id is not None:
                self._send(socket, {"jsonrpc": "2.0", "id": request_id, "error": {"code": -32601, "message": "unsupported method %s" % method}})
            elif method is None and request_id == 1 and message.get("error"):
                self.last_error = "HostLink refused this profile: %s" % message["error"].get("message")
                self._stopped.set()
                return
            # $/cancelRequest cannot safely stop a worker thread; the result is still sent.

    def _run(self):
        while not self._stopped.is_set():
            socket = None
            try:
                socket = _HostWebSocket(_host_url).connect()
                self.last_error = None
                self._socket = socket
                self._serve(socket)
            except BaseException as error:
                self.last_error = "%s: %s" % (type(error).__name__, error)
            finally:
                if self._socket is socket:
                    self._socket = None
                if socket is not None:
                    socket.close()
            if not self._stopped.is_set():
                self._stopped.wait(_host_retry)


__hostlink__ = _HostLinkPythonHandle()
`;
  return `exec(${pythonString(source)}, globals(), locals())`;
}
