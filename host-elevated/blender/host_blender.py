bl_info = {
    "name": "Host Blender",
    "author": "Host",
    "version": (1, 0, 0),
    "blender": (4, 2, 0),
    "category": "Development",
    "description": "Connect the local HostLink Python profile",
}

import bpy
import ctypes
from ctypes import wintypes
import queue
import sys
import tempfile
from pathlib import Path
import urllib.request

HOST_PORT = 8792
PROFILE = "host-blender-py"
_STATE = "_host_blender_connection"
_kernel = ctypes.WinDLL("kernel32", use_last_error=True)
_kernel.CreateMutexW.argtypes = (wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR)
_kernel.CreateMutexW.restype = wintypes.HANDLE
_kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
_kernel.CloseHandle.restype = wintypes.BOOL


def encode_blender_image(image):
    scene = bpy.context.scene
    suffixes = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp"}
    temporary_scene = None
    with tempfile.TemporaryDirectory(prefix="host-blender-image-") as directory:
        try:
            if scene.render.image_settings.file_format not in suffixes:
                temporary_scene = scene.copy()
                scene = temporary_scene
                scene.render.image_settings.file_format = "PNG"
                scene.render.image_settings.color_depth = "8"
            settings = scene.render.image_settings
            output = Path(directory) / ("image" + suffixes[settings.file_format])
            image.save_render(str(output), scene=scene)
            return output.read_bytes()
        finally:
            if temporary_scene is not None:
                bpy.data.scenes.remove(temporary_scene)


class Connection:
    def __init__(self):
        self.mutex = None
        self.namespace = None
        self.tasks = queue.Queue()
        self.timer = self.tick

    def dispatch(self, callback):
        self.tasks.put(callback)

    def claim(self):
        handle = _kernel.CreateMutexW(None, False, "Local\\HostBlenderPy")
        error = ctypes.get_last_error()
        if not handle:
            raise ctypes.WinError(error)
        if error == 183:  # ERROR_ALREADY_EXISTS
            _kernel.CloseHandle(handle)
            return False
        self.mutex = handle
        return True

    def tick(self):
        if self.namespace is None:
            try:
                if self.mutex is None and not self.claim():
                    return 1.0
                url = f"http://127.0.0.1:{HOST_PORT}/host-link/exec.py?profile={PROFILE}"
                with urllib.request.urlopen(url, timeout=0.25) as response:
                    source = response.read()
                ns = {"__name__": "__host_blender__", "bpy": bpy,
                      "__hostlink_dispatch__": self.dispatch}
                exec(source, ns, ns)
                link = ns["__hostlink__"]
                if hasattr(link, "register_serializer"):
                    link.register_serializer(bpy.types.Image, encode_blender_image)
                self.namespace = ns
            except Exception:
                self.release()
                return 1.0
        # A bounded batch keeps network traffic from starving the UI.
        for _ in range(16):
            try:
                callback = self.tasks.get_nowait()
            except queue.Empty:
                break
            try:
                callback()
            except Exception:
                # A disconnected socket can make an obsolete response fail.
                pass
        return 0.05

    def release(self):
        if self.mutex is not None:
            _kernel.CloseHandle(self.mutex)
            self.mutex = None

    def close(self):
        if bpy.app.timers.is_registered(self.timer):
            bpy.app.timers.unregister(self.timer)
        if self.namespace is not None:
            self.namespace["__hostlink__"].close()
            self.namespace = None
        self.release()


def register():
    if bpy.app.background:
        return
    if getattr(sys, _STATE, None) is None:
        state = Connection()
        setattr(sys, _STATE, state)
        bpy.app.timers.register(state.timer, first_interval=0.1, persistent=True)


def unregister():
    state = getattr(sys, _STATE, None)
    if state is not None:
        state.close()
        delattr(sys, _STATE)


if __name__ == "__main__":
    register()
