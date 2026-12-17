# Loaded into a private module namespace, then installed into the SwPy runner.
import inspect
import json
import os
import tempfile

def _solidworks_png(bitmap):
    from System.Drawing.Imaging import ImageFormat
    from System.IO import MemoryStream
    stream = MemoryStream()
    try:
        bitmap.Save(stream, ImageFormat.Png)
        return bytes(stream.ToArray())
    finally:
        stream.Dispose()

def _solidworks_view(value):
    from swpy import _host
    from SwPy.Scripting import ComInfo
    from System.Drawing import Bitmap
    doc = _host.active_doc()
    active = doc.ActiveView if doc is not None else None
    if active is None or ComInfo.Identity(active.raw) != ComInfo.Identity(value.raw):
        raise ValueError("Only the active SOLIDWORKS model view can be exported with SaveBMP")
    width, height = int(value.FrameWidth), int(value.FrameHeight)
    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "view.bmp")
        if not doc.SaveBMP(path, width, height):
            raise RuntimeError("SOLIDWORKS SaveBMP failed")
        bitmap = Bitmap(path)
        try:
            return _solidworks_png(bitmap)
        finally:
            bitmap.Dispose()

def _solidworks_com(value):
    if "IModelView" in value.interfaces:
        return _solidworks_view(value)
    return {"type": type(value).__module__ + "." + type(value).__qualname__,
            "preview": _host_safe_repr(value)}

def _solidworks_result(value):
    # Keep the existing unbounded JSON-compatible result contract. Use the
    # shared HostLink wire serializer for images and other non-JSON objects.
    try:
        json.dumps(value, allow_nan=False)
    except (TypeError, ValueError, OverflowError, RecursionError):
        wire = _host_wire(value)
        return repr(_host_display_wire(wire)), wire
    return repr(value), value

def install():
    from swpy import _host
    from swpy.com import Com
    import clr
    clr.AddReference("System.Drawing")
    from System.Drawing import Image
    _host_register_serializer(Com, _solidworks_com)
    _host_register_serializer(Image, _solidworks_png)
    # Replace only the final-expression projection of a compatible runner.
    # Preserve the evaluator, session dict, stdout capture and error behavior.
    _host._host_serialize_result = _solidworks_result
    if getattr(_host.run, "_host_image_serialization", False):
        return True
    source = inspect.getsource(_host.run)
    # Match the existing runner projection precisely
    old = '                    res["result"] = repr(value)\n                    if _jsonable(value):\n                        res["value"] = value'
    new = '                    res["result"], res["value"] = _host_serialize_result(value)'
    if source.count(old) != 1:
        raise RuntimeError("Unexpected SwPy result projection; Host image serializer needs adaptation")
    exec(compile(source.replace(old, new), _host.__file__, "exec"), _host.__dict__)
    _host.run._host_image_serialization = True
    return True
