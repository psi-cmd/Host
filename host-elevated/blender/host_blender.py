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
import math
import sys
import tempfile
from pathlib import Path
import urllib.request

# create.mjs writes the gateway's local address and the local token file here.
HOST_URL = "http://127.0.0.1:10820"
HOST_TOKEN_FILE = ""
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


class DesignControls:
    """Runtime-only native UI for agent-defined Blender parameters."""

    def __init__(self):
        self.groups = []
        self.classes = []
        self.visible = False
        self.scene = None
        self.workspace = None
        self.preview_timer = None
        self.load_handler = None
        self.undo_handlers = []
        self.undoing = False
        self.undo_generation = 0
        self.undo_safe_callbacks = False
        self.scene_binding = None
        self.title = None
        self._slider_slots = {}
        self._next_slot = 0
        self._group_slots = {}

    @staticmethod
    def group(label, *items, when=None, placement="before_preview", icon=None,
              collapsible=True, default_closed=False):
        if placement not in {"before_preview", "after_preview"}:
            raise ValueError("Unknown group placement: " + str(placement))
        if when is not None and not callable(when):
            raise TypeError("when must be a callable accepting the draw context")
        return {"label": label, "items": items, "when": when,
                "placement": placement, "icon": icon,
                "collapsible": collapsible, "default_closed": default_closed}

    @staticmethod
    def _id_binding(root):
        # Store only scalar identifiers; never cache an RNA wrapper across Undo.
        for prop in bpy.data.bl_rna.properties:
            if prop.type != "COLLECTION":
                continue
            if getattr(prop.fixed_type, "identifier", None) != root.bl_rna.identifier:
                continue
            return (prop.identifier, root.session_uid, root.name_full)
        raise ValueError("Unsupported ID owner: " + root.bl_rna.identifier)

    @staticmethod
    def _resolve_id(binding):
        collection, uid, name = binding
        ids = getattr(bpy.data, collection)
        candidate = ids.get(name)
        if candidate is not None and candidate.session_uid == uid:
            return candidate
        for candidate in ids:
            if candidate.session_uid == uid:
                return candidate
        raise ReferenceError("Control ID unavailable: " + name)

    @staticmethod
    def _locator(target):
        root = target.id_data
        if not isinstance(root, bpy.types.ID):
            return None
        path = "" if target == root else target.path_from_id()
        if root.is_embedded_data:
            for collection in (bpy.data.materials, bpy.data.worlds,
                               bpy.data.lights, bpy.data.scenes):
                for parent in collection:
                    if getattr(parent, "node_tree", None) == root:
                        return (DesignControls._id_binding(parent), "node_tree", path)
            raise ValueError("Unsupported embedded ID")
        return (DesignControls._id_binding(root), "", path)

    def _target(self, item, context=None):
        if self.undoing:
            raise ReferenceError("Undo/Redo in progress")
        resolver = item.get("context_target")
        if resolver is not None and (context is not None or item.get("locator") is None):
            if self.undo_generation and not self.undo_safe_callbacks:
                raise ReferenceError("Context callback requires rebinding after Undo")
            ctx = context or bpy.context
            if context is None and getattr(ctx, "space_data", None) is None:
                screen = ctx.screen
                area = next((a for a in screen.areas if a.type == "VIEW_3D"), None) if screen else None
                if area is not None:
                    with bpy.context.temp_override(area=area):
                        return resolver(bpy.context)
            return resolver(ctx)
        locator = item.get("locator")
        if locator is not None:
            binding, embedded, path = locator
            root = self._resolve_id(binding)
            if embedded:
                root = getattr(root, embedded)
            if root is None:
                raise ReferenceError("Embedded control ID unavailable")
            return root.path_resolve(path) if path else root
        if self.undo_generation:
            raise ReferenceError("Non-ID control requires rebinding after Undo")
        return item["target"]

    def _callback_available(self):
        return not self.undoing and (not self.undo_generation or self.undo_safe_callbacks)

    @staticmethod
    def prop(target, property, *, label=None, key=None, slider=False, description=None, when=None, icon=None, context_target=None):
        if when is not None and not callable(when):
            raise TypeError("when must be a callable accepting the draw context")
        rna = target.bl_rna.properties.get(property)
        if rna is None:
            raise ValueError("Unknown RNA property: " + property)
        label = label or rna.name
        locator = DesignControls._locator(target)
        return {"kind": "prop", "label": label, "key": key or label,
                "target": target if locator is None and context_target is None else None, "locator": locator,
                "property": property, "slider": slider,
                "description": rna.description if description is None else description,
                "when": when, "icon": icon, "context_target": context_target}

    @staticmethod
    def slider(label, *, get, set, min, max, key=None, precision=3, description="", when=None, icon=None):
        if when is not None and not callable(when):
            raise TypeError("when must be a callable accepting the draw context")
        if not callable(get) or not callable(set) or min >= max:
            raise ValueError("slider requires get/set callables and min < max")
        return {"kind": "slider", "label": label, "key": key or label,
                "get": get, "set": set, "min": min, "max": max,
                "precision": precision, "description": description, "when": when, "icon": icon}

    @staticmethod
    def space(factor=0.6, *, when=None):
        """A visual break between aligned runs, not a control or group."""
        factor = float(factor)
        if not math.isfinite(factor) or factor <= 0:
            raise ValueError("Space factor must be finite and positive")
        if when is not None and not callable(when):
            raise TypeError("when must be a callable accepting the draw context")
        return {"kind": "space", "factor": factor, "when": when}

    @staticmethod
    def _icon_args(icon):
        if icon is None:
            return {}
        if isinstance(icon, str):
            return {"icon": icon}
        if isinstance(icon, int) and not isinstance(icon, bool) and icon > 0:
            return {"icon_value": icon}
        raise ValueError("Expected a Blender icon name or positive icon_value")

    @staticmethod
    def _redraw():
        wm = bpy.context.window_manager
        if wm is None:
            return
        for window in wm.windows:
            for area in window.screen.areas:
                if area.type == "VIEW_3D":
                    area.tag_redraw()

    def _value(self, item):
        if item["kind"] == "slider" and not self._callback_available():
            raise ReferenceError("Slider callback requires rebinding after Undo")
        value = (item["get"]() if item["kind"] == "slider" else
                 getattr(self._target(item), item["property"]))
        if isinstance(value, (bool, int, float, str)) or value is None:
            return value
        if isinstance(value, bpy.types.ID):
            return {"type": value.bl_rna.identifier, "name": value.name_full}
        if isinstance(value, set):
            return sorted(value)
        if isinstance(value, bpy.types.bpy_struct):
            return repr(value)
        return list(value)

    @staticmethod
    def _walk(groups, parents=()):
        for group in groups:
            path = parents + (group,)
            for item in group["items"]:
                if "items" in item:
                    yield from DesignControls._walk((item,), path)
                elif item.get("kind") != "space":
                    yield path, item

    @staticmethod
    def _copy_group(group):
        return {**group, "items": [DesignControls._copy_group(item)
                if "items" in item else dict(item) for item in group["items"]]}

    def values(self):
        result = {}
        for _, item in self._walk(self.groups):
            try:
                result[item["key"]] = self._value(item)
            except (ReferenceError, ValueError):
                result[item["key"]] = None
        return result

    def describe(self):
        # Keep the catalog shallow enough for HostLink's bounded JSON projection.
        result = {"title": self.title,
                  "visible": self.visible,
                  "scene": self.scene_binding[2] if self.scene_binding else None,
                  "workspace": self.workspace.name if self.workspace else None,
                  "controls": []}
        for path, item in self._walk(self.groups):
            group = path[-1]
            row = {"group": group["label"], "key": item["key"],
                   "label": item["label"], "type": item["kind"],
                   "description": item.get("description", "")}
            row["group_path"] = [g["label"] for g in path]
            row["ancestor_when"] = [getattr(g["when"], "__qualname__", type(g["when"]).__name__) for g in path[:-1] if g.get("when") is not None]
            row["placement"] = group.get("placement", "before_preview")
            row["collapsible"] = group.get("collapsible", True)
            row["default_closed"] = group.get("default_closed", False)
            for field, icon in (("group_icon", group.get("icon")), ("icon", item.get("icon"))):
                if icon is not None:
                    row[field] = icon
            for field, predicate in (("group_when", group.get("when")),
                                     ("when", item.get("when"))):
                if predicate is not None:
                    row[field] = getattr(predicate, "__qualname__", type(predicate).__name__)
            if item["kind"] == "slider":
                row.update(min=item["min"], max=item["max"],
                           precision=item["precision"],
                           getter=getattr(item["get"], "__qualname__", type(item["get"]).__name__),
                           setter=getattr(item["set"], "__qualname__", type(item["set"]).__name__))
            else:
                prop = item["property"]
                try:
                    target = self._target(item)
                    rna = target.bl_rna.properties[prop]
                    owner = target.id_data
                    row["binding"] = {
                        "datablock": owner.name_full if isinstance(owner, bpy.types.ID) else None,
                        "datablock_type": owner.bl_rna.identifier if owner else None,
                        "rna_type": target.bl_rna.identifier,
                        "property": prop,
                        "path": target.path_from_id(prop) if owner else None,
                        "value_type": rna.type,
                        "readonly": target.is_property_readonly(prop),
                    }
                    if isinstance(owner, bpy.types.ID) and owner.is_embedded_data:
                        # Embedded node trees often share the name "Shader Nodetree".
                        for collection in (bpy.data.materials, bpy.data.worlds,
                                           bpy.data.lights, bpy.data.scenes):
                            parent = next((obj for obj in collection
                                           if getattr(obj, "node_tree", None) == owner), None)
                            if parent is not None:
                                row["binding"].update(
                                    owner=parent.name_full,
                                    owner_type=parent.bl_rna.identifier)
                                break
                    if rna.type in {"FLOAT", "INT"}:
                        row.update(min=rna.hard_min, max=rna.hard_max)
                    if not row["description"]:
                        row["description"] = rna.description
                except (ReferenceError, RuntimeError, ValueError) as error:
                    row["error"] = str(error)
            try:
                row["value"] = self._value(item)
            except Exception as error:
                row["error"] = str(error)
            result["controls"].append(row)
        return result

    def set(self, key, value):
        for _, item in self._walk(self.groups):
            if item["key"] != key:
                continue
            if item["kind"] == "slider":
                if not self._callback_available():
                    raise ReferenceError("Slider callback requires rebinding after Undo")
                value = float(value)
                if not math.isfinite(value) or not item["min"] <= value <= item["max"]:
                    raise ValueError("Slider value outside its declared range: " + key)
                item["set"](value)
            else:
                setattr(self._target(item), item["property"], value)
            self._redraw()
            return self._value(item)
        raise KeyError(key)

    def hide(self):
        self.visible = False
        self._redraw()

    def clear(self):
        """Retire the layout without freeing RNA that native UI may still reference."""
        self.hide()
        if self.preview_timer is not None:
            if bpy.app.timers.is_registered(self.preview_timer):
                bpy.app.timers.unregister(self.preview_timer)
            self.preview_timer = None
        self._slider_slots = {}
        self.groups = []
        self.title = None
        self.scene_binding = None
        self.scene = None
        self.workspace = None
        self.undoing = False
        self.undo_generation = 0
        self.undo_safe_callbacks = False

    def _allocate_slot(self, prefix):
        name = "%s_%d" % (prefix, self._next_slot)
        self._next_slot += 1
        return name

    def _slider_property(self, name, item):
        owner = self
        def get_value(_state):
            current = owner._slider_slots.get(name)
            if current is None or not owner.visible or not owner._callback_available():
                return 0.0
            return float(current["get"]())
        def set_value(_state, value):
            current = owner._slider_slots.get(name)
            if current is not None and owner.visible and owner._callback_available():
                current["set"](value)
        return bpy.props.FloatProperty(
            name=item["label"], min=item["min"], max=item["max"],
            description=item.get("description", ""),
            precision=item["precision"], get=get_value, set=set_value,
            options={'SKIP_SAVE'})

    @staticmethod
    def _same_slider(a, b):
        return (a["get"] is b["get"] and a["set"] is b["set"] and
                all(a.get(k) == b.get(k) for k in
                    ("key", "label", "min", "max", "precision", "description")))

    def _publish(self, title, groups, items, scene_binding, undo_safe_callbacks):
        # RNA additions are append-only. A changed schema gets a fresh slot;
        # callbacks for retired slots become inert, never dispatch to another key.
        cls = self.classes[0]
        same_scope = (self.scene_binding == scene_binding and
                      self.undo_safe_callbacks == undo_safe_callbacks and
                      (not self.undo_generation or self.undo_safe_callbacks))
        previous = {item["key"]: (name, item) for name, item in self._slider_slots.items()} if same_scope else {}
        slots = {}
        for item in items:
            if item["kind"] != "slider":
                continue
            old = previous.get(item["key"])
            if old is not None and self._same_slider(old[1], item):
                name = old[0]
            else:
                name = self._allocate_slot("control")
                setattr(cls, name, self._slider_property(name, item))
            item["rna_name"] = name
            slots[name] = item
        def declare_nested(group, path, depth):
            path = path + (group["label"],)
            if depth and group.get("collapsible", True):
                identity = (path, group.get("default_closed", False))
                name = self._group_slots.get(identity)
                if name is None:
                    name = self._allocate_slot("group_open")
                    setattr(cls, name, bpy.props.BoolProperty(
                        name=group["label"], default=not group.get("default_closed", False),
                        options={'SKIP_SAVE'}))
                    self._group_slots[identity] = name
                group["_open_rna"] = name
            for index, child in enumerate(group["items"]):
                if "items" in child:
                    declare_nested(child, path + (index,), depth + 1)
        for index, group in enumerate(groups):
            declare_nested(group, (index,), 0)
        if self.preview_timer is not None:
            if bpy.app.timers.is_registered(self.preview_timer):
                bpy.app.timers.unregister(self.preview_timer)
            self.preview_timer = None
        # Publish only after all additions succeed. No native type is removed.
        self._slider_slots = slots
        self.groups = groups
        self.title = title
        self.scene = bpy.context.scene
        self.scene_binding = scene_binding
        self.undo_safe_callbacks = undo_safe_callbacks
        self.undo_generation = 0
        self.undoing = False
        self.visible = True

    def _open_workspace(self, window, preview):
        workspace = bpy.data.workspaces.get("Host Design")
        if workspace is None:
            before = set(bpy.data.workspaces)
            with bpy.context.temp_override(window=window):
                if bpy.ops.workspace.duplicate() != {"FINISHED"}:
                    raise RuntimeError("Could not duplicate Blender workspace")
            workspace = next(ws for ws in bpy.data.workspaces if ws not in before)
            workspace.name = "Host Design"
        self.workspace = workspace
        workspace.use_pin_scene = False
        window.workspace = workspace
        attempts = 0

        def configure():
            nonlocal attempts
            if not self.visible:
                self.preview_timer = None
                return None
            if window.workspace != workspace:
                attempts += 1
                if attempts < 20:
                    return 0.1
                self.preview_timer = None
                return None
            if window.scene != self.scene:
                window.scene = self.scene
            areas = [a for a in window.screen.areas if a.type == "VIEW_3D"]
            if not areas:
                area = max(window.screen.areas, key=lambda a: a.width * a.height)
                area.type = "VIEW_3D"
            else:
                area = max(areas, key=lambda a: a.width * a.height)
            view = area.spaces.active
            view.show_region_ui = True
            view.overlay.show_overlays = False
            view.shading.use_scene_lights = True
            view.shading.use_scene_world = True
            view.shading.type = preview
            if self.scene.camera:
                view.region_3d.view_perspective = "CAMERA"
                view.region_3d.view_camera_zoom = 25
            region = next((r for r in area.regions if r.type == "UI"), None)
            if region is not None:
                try:
                    with bpy.context.temp_override(window=window, area=area, region=region):
                        region.active_panel_category = "Design"
                except (AttributeError, TypeError, RuntimeError):
                    pass  # Some Blender layouts expose the active tab as read-only.
            area.tag_redraw()
            self.preview_timer = None
            return None

        self.preview_timer = configure
        bpy.app.timers.register(configure, first_interval=0.1)

    def show(self, title, groups, *, preview="MATERIAL", workspace=True,
             undo_safe_callbacks=False):
        if preview not in {"SOLID", "MATERIAL", "RENDERED", "WIREFRAME"}:
            raise ValueError("Unknown viewport shading mode: " + preview)
        groups = [self._copy_group(group) for group in groups]
        # Compatibility for old callers: explicit after_preview groups migrate
        # into a normal parent, rather than a special root-level draw control.
        legacy = [g for g in groups if g.get("placement") == "after_preview"]
        if legacy:
            groups = [g for g in groups if g.get("placement") != "after_preview"]
            for g in legacy:
                g["placement"] = "before_preview"
            area = bpy.context.area
            if area is None or area.type != "VIEW_3D":
                screen = bpy.context.screen
                area = next((a for a in screen.areas if a.type == "VIEW_3D"), None) if screen else None
            if area is None:
                raise RuntimeError("Legacy after_preview layout requires a 3D Viewport")
            groups.append(self.group("Preview & Rendering",
                self.prop(area.spaces.active.shading, "type", label="Preview mode",
                          key="preview_mode", icon="SHADING_RENDERED",
                          context_target=lambda ctx: ctx.space_data.shading),
                *legacy, icon="RENDER_STILL"))
        items = [item for _, item in self._walk(groups)]
        if len({item["key"] for item in items}) != len(items):
            raise ValueError("Control keys must be unique")
        scene_binding = self._id_binding(bpy.context.scene)
        if not self.classes:
            self._register_ui()
        self._publish(title, groups, items, scene_binding, undo_safe_callbacks)
        if not bpy.app.background and workspace:
            window = bpy.context.window or bpy.context.window_manager.windows[0]
            self._open_workspace(window, preview)
        else:
            self.workspace = None
        self._redraw()

    def _register_ui(self):
        owner = self
        class HOSTDESIGN_PG_controls(bpy.types.PropertyGroup):
            pass

        class HOSTDESIGN_PT_controls(bpy.types.Panel):
            bl_idname = "HOSTDESIGN_PT_controls"
            bl_label = "Design"
            bl_space_type = "VIEW_3D"
            bl_region_type = "UI"
            bl_category = "Design"

            @classmethod
            def poll(cls, context):
                if not owner.visible or owner.undoing or owner.scene_binding is None:
                    return False
                return (context.scene.session_uid == owner.scene_binding[1] and
                        (owner.workspace is None or context.workspace == owner.workspace))

            def draw_header(self, context):
                if owner.title:
                    self.layout.label(text=owner.title)

            def draw(self, context):
                state = context.window_manager.host_design_controls
                def visible_items(group):
                    predicate = group.get("when")
                    if predicate is not None and (not owner._callback_available() or not predicate(context)):
                        return []
                    result = []
                    pending = None
                    for item in group["items"]:
                        if "items" in item:
                            if not visible_items(item):
                                continue
                        elif item.get("when") is not None and (not owner._callback_available() or not item["when"](context)):
                            continue
                        if item.get("kind") == "space":
                            if result and (pending is None or item["factor"] > pending["factor"]):
                                pending = item
                            continue
                        if pending is not None:
                            result.append(pending)
                            pending = None
                        result.append(item)
                    return result

                def draw_group(layout, group, path, depth):
                    items = visible_items(group)
                    if not items:
                        return
                    icon = owner._icon_args(group.get("icon"))
                    if group.get("collapsible", True) and depth == 0:
                        header, body = layout.panel(
                            "host_design_%s_%s" % ("_".join(map(str, path)), group["label"]),
                            default_closed=group.get("default_closed", False))
                        header.label(text=group["label"], **icon)
                        if body is None:
                            return
                    elif group.get("collapsible", True):
                        header = layout.row(align=True)
                        name = group["_open_rna"]
                        opened = getattr(state, name)
                        cell = header.row(align=True)
                        cell.ui_units_x = 1
                        cell.prop(state, name, text="", emboss=False,
                                  icon="TRIA_DOWN" if opened else "TRIA_RIGHT")
                        header.label(text=group["label"], **icon)
                        if not opened:
                            return
                        body = layout
                    else:
                        body = layout.box()
                        body.label(text=group["label"], **icon)
                    inset = body.row()
                    spacer = inset.row()
                    spacer.ui_units_x = 0.8
                    spacer.separator()
                    content = inset.column(align=False)
                    box = None
                    for item in items:
                        if item.get("kind") == "space":
                            content.separator(factor=item["factor"])
                            box = None
                            continue
                        if "items" in item:
                            index = next(i for i, child in enumerate(group["items"]) if child is item)
                            draw_group(content, item, path + (index,), depth + 1)
                            box = None
                            continue
                        if box is None:
                            box = content.column(align=True)
                        row = box
                        if item.get("icon") is not None:
                            row = box.row(align=True)
                            icon_cell = row.row(align=True)
                            icon_cell.ui_units_x = 1
                            icon_cell.label(text="", **owner._icon_args(item["icon"]))
                        if item["kind"] == "prop":
                            try:
                                target = owner._target(item, context)
                            except (ReferenceError, ValueError):
                                row.enabled = False
                                row.label(text=item["label"] + " (unavailable)")
                            else:
                                row.prop(target, item["property"],
                                         text=item["label"], slider=item["slider"])
                        elif owner._callback_available():
                            slider_state = (context.scene.host_design_controls
                                            if owner.undo_safe_callbacks else state)
                            row.prop(slider_state, item["rna_name"], slider=True)
                        else:
                            row.enabled = False
                            row.label(text=item["label"] + " (rebind required)")
                for index, group in enumerate(owner.groups):
                    draw_group(self.layout, group, (index,), 0)

        try:
            for cls in (HOSTDESIGN_PG_controls, HOSTDESIGN_PT_controls):
                bpy.utils.register_class(cls)
                self.classes.append(cls)
            bpy.types.WindowManager.host_design_controls = bpy.props.PointerProperty(
                type=HOSTDESIGN_PG_controls)
            bpy.types.Scene.host_design_controls = bpy.props.PointerProperty(
                type=HOSTDESIGN_PG_controls)
            # Keep RNA registered across file changes, retire only bindings.
            @bpy.app.handlers.persistent
            def on_load(*args):
                owner.clear()
            self.load_handler = on_load
            bpy.app.handlers.load_pre.append(on_load)
            @bpy.app.handlers.persistent
            def before_undo(*args):
                if owner.scene_binding is None:
                    return
                owner.undoing = True
                # A pending workspace initializer captures pre-undo UI objects.
                if owner.preview_timer is not None:
                    if bpy.app.timers.is_registered(owner.preview_timer):
                        bpy.app.timers.unregister(owner.preview_timer)
                    owner.preview_timer = None
                owner.undo_generation += 1
                owner._undo_workspace_binding = (owner._id_binding(owner.workspace)
                                                 if owner.workspace is not None else None)
                owner.workspace = None
                owner.scene = None
            @bpy.app.handlers.persistent
            def after_undo(*args):
                if owner.scene_binding is None:
                    return
                try:
                    owner.scene = owner._resolve_id(owner.scene_binding)
                except ReferenceError:
                    owner.scene = None
                binding = owner._undo_workspace_binding
                if binding is not None:
                    try:
                        owner.workspace = owner._resolve_id(binding)
                    except ReferenceError:
                        owner.workspace = None
                owner.undoing = False
                owner._redraw()
            for event, callback in (("undo_pre", before_undo), ("redo_pre", before_undo),
                                    ("undo_post", after_undo), ("redo_post", after_undo)):
                handlers = getattr(bpy.app.handlers, event)
                handlers.append(callback)
                owner.undo_handlers.append((handlers, callback))
        except Exception:
            # Initial registration failed before any panel was published.
            # Do not try to unregister a partially exposed native type here.
            self.clear()
            raise


class Connection:
    def __init__(self):
        self.mutex = None
        self.namespace = None
        self.controls = getattr(sys, "_host_blender_design_controls", None)
        if self.controls is None:
            self.controls = DesignControls()
            setattr(sys, "_host_blender_design_controls", self.controls)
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
                token = Path(HOST_TOKEN_FILE).read_text(encoding="utf-8").strip()
                request = urllib.request.Request(
                    f"{HOST_URL}/host-link/exec.py?profile={PROFILE}",
                    headers={"Authorization": "Bearer " + token})
                with urllib.request.urlopen(request, timeout=0.25) as response:
                    source = response.read()
                ns = {"__name__": "__host_blender__", "bpy": bpy,
                      "controls": self.controls,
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
            self.controls.clear()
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
