// Shared Python value projection for embedded execution runtimes.
export const PYTHON_VALUE_SERIALIZER = `import base64 as _host_base64
import io as _host_io
import math as _host_math
import sys as _host_sys

_host_serializers = {}


def _host_register_serializer(object_type, serializer):
    if not isinstance(object_type, type) or not callable(serializer):
        raise TypeError("register_serializer requires a type and a callable")
    _host_serializers[object_type] = serializer


def _host_image_wire(raw):
    if raw.startswith(b"\\x89PNG\\r\\n\\x1a\\n"):
        mime = "image/png"
    elif raw.startswith(b"\\xff\\xd8\\xff"):
        mime = "image/jpeg"
    elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        mime = "image/webp"
    else:
        return None
    return {"type": "image", "mimeType": mime, "bytes": len(raw),
            "data": _host_base64.b64encode(raw).decode("ascii")}


def _host_pillow_bytes(value):
    stream = _host_io.BytesIO()
    if value.mode not in ("1", "L", "LA", "P", "RGB", "RGBA", "I", "I;16"):
        value = value.convert("RGBA")
    value.save(stream, format="PNG")
    return stream.getvalue()


def _host_display_wire(value):
    if isinstance(value, dict):
        if (value.get("type") == "image" and isinstance(value.get("data"), str)
                and "mimeType" in value and "bytes" in value):
            return {"type": "image", "mimeType": value["mimeType"], "bytes": value["bytes"]}
        return {key: _host_display_wire(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_host_display_wire(item) for item in value]
    return value


def _host_safe_repr(value, limit=4000):
    try:
        text = repr(value)
    except BaseException as error:
        text = "<repr failed: %s>" % (error,)
    return text if len(text) <= limit else text[:limit] + "..."


def _host_wire(value, depth=0, seen=None, converted=False):
    if seen is None:
        seen = set()
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if _host_math.isfinite(value):
            return value
        return {"type": "float", "value": repr(value)}
    if isinstance(value, (bytes, bytearray, memoryview, _host_io.BytesIO)):
        raw = value.getvalue() if isinstance(value, _host_io.BytesIO) else bytes(value)
        image = _host_image_wire(raw)
        if image is not None:
            return image
        return {"type": type(value).__name__, "length": len(raw), "preview": _host_base64.b64encode(raw[:96]).decode("ascii")}
    if not converted:
        for object_type in type(value).__mro__:
            serializer = _host_serializers.get(object_type)
            if serializer is not None:
                return _host_wire(serializer(value), depth, seen, converted=True)
        pillow = _host_sys.modules.get("PIL.Image")
        if pillow is not None and isinstance(value, getattr(pillow, "Image", ())):
            return _host_image_wire(_host_pillow_bytes(value))
    if depth >= 4:
        return {"type": type(value).__module__ + "." + type(value).__qualname__, "preview": _host_safe_repr(value, 1000)}
    identity = id(value)
    if identity in seen:
        return {"type": "circular", "preview": _host_safe_repr(value, 1000)}
    seen.add(identity)
    if isinstance(value, dict):
        out = {}
        for index, (key, item) in enumerate(value.items()):
            if index >= 100:
                break
            out[str(key)] = _host_wire(item, depth + 1, seen)
        return out
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_host_wire(item, depth + 1, seen) for item in list(value)[:100]]
    if isinstance(value, BaseException):
        return {"type": type(value).__name__, "message": str(value), "repr": _host_safe_repr(value)}
    return {
        "type": type(value).__module__ + "." + type(value).__qualname__,
        "preview": _host_safe_repr(value),
        "keys": list(getattr(value, "__dict__", {}).keys())[:100] if hasattr(value, "__dict__") else [],
    }


`;
