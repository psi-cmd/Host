Use open() to get the profile, then host.run({on:'houdini-py'}, pythonSource). Existing manual connections may require explicit hdefereval main-thread dispatch. viewport({width,height}) returns the active Scene Viewer flipbook PNG. Pass it to host.observe.image. New launch uses waitforui and a temporary bootstrap. startupSource() returns a uiready.py-compatible script; no permanent installation is performed. A cold start of Houdini 22 takes about 45-50 s, longer than one apply. `open()` waits about 20 s per call; while the Houdini it launched is still starting it throws `HOUDINI_STARTING`, so call `open()` again (it does not launch a second copy). `HOUDINI_EXITED` means that process quit before `houdini-py` connected. `HOUDINI_EXE_MISSING` means no `Houdini <version>` folder was found under `Program Files/Side Effects Software` and `HOST_HOUDINI_EXE` is not set; set it in `secrets.env`, or pass `{ exe: absolutePath }` to `host.elevated.load("houdini", ...)`.
Viewport PNGs are composited over black before Host observation to preserve the appearance of translucent volumes; raw transparent RGB values are not used for visual comparison.

## Stage-local fidelity and caching

When building a Houdini workflow with expensive procedural sources or simulations, treat cache boundaries as part of the creative workflow, not as a final export step. Explore a stage at the lowest fidelity sufficient for the decision being made. Once its shape/behavior is accepted, bake that stage at production fidelity and use the baked result as the input for downstream exploration. Do not carry an unnecessarily low-fidelity source into dynamics tuning, then change its fidelity at the end. Upstream edits remain possible: explicitly return to that stage, revise it, and bake a new cache version.

Place native File Cache or equivalent Houdini nodes at expensive, stable boundaries (e.g. particle rasterization before source scaling/field mapping and the pyro solver, then simulation fields before expensive lookdev). Keep injection multipliers and dynamics controls downstream of the source cache; keep shading downstream of simulation caches. Cache only the relevant frame range and consumed fields when equivalence is verified. An inactive source should select empty fields without cooking its live generator merely to determine emptiness. Keep a live preview path and an explicit cached production path; use stable cache paths/versioning, retain the editable upstream graph, and do not silently overwrite an accepted bake. Missing required cache frames should be reported rather than silently substituted.

Measure end-to-end wall time and upstream cook counts before/after changes; GPU solver time is not total frame time. Verify that downstream edits reuse accepted caches and that changing an upstream stage can deliberately rebuild them. Check cache completeness and frame/field identity before enabling downstream consumption. Avoid adding a custom cache manager if native nodes suffice. Do not force caching of inexpensive interactive stages just for symmetry.

### Separate residency from persistence

Distinguish persistent accepted bakes, hot source reads in CPU RAM, simulation restart state, and visualization-only history. Prefer native bounded File Cache memory frames and Cache SOP/COP nodes for repeated interaction; do not write session-only history to disk by default. Keep only the fields consumed by lookdev (e.g. density, temperature, flame), not velocity/collision/pressure simply because they exist in the solver. Place the visualization cache before editable lookdev, enable upstream invalidation, and measure non-sequential frame seeks as well as sequential simulation. Check RAM/VRAM budget and configure COP VRAM limits as needed; avoid using all GPU memory for history while rendering.

Verify actual storage types and memory use rather than assuming a precision menu changes VDB representation. In Houdini 22.0.368, Geometry to Layer and Layer Properties set to 16-bit still emitted Float/Vec3f VDB in the tested pyro workflow. Standard Houdini Volume + Volume Compress can genuinely use FP16 in RAM; the VDB write-16-bit flag is disk-only. Test numerical error, spatial registration, mask sensitivity and downstream conversion costs before adopting reduced precision.

## Native image passthrough

The launch bootstrap, and `open()` / `serializers()` on an already-connected session, register Python HostLink serializers via `__hostlink__.register_serializer`. Native Houdini objects can then be returned as the final expression of a `houdini-py` run and observed without manual file export or base64:

~~~text
! houdini-py run r
hou.ui.paneTabOfType(hou.paneTabType.SceneViewer)
! <EOF>
return await host.observe.image(r.value);
~~~

| Returned object | Image produced |
|---|---|
| `hou.SceneViewer` | Flipbook of the current frame at viewport size, PNG with alpha (not composited over black; `viewport()` still composites). |
| `hou.CopNode` (Copernicus) | First image-layer output (Mono/RGB/RGBA/UV/ID); float layers linear to sRGB, integer/ID layers normalised; VDB/geometry outputs skipped. |
| `hou.ImageLayer` | Same conversion as above. |
| `hou.Cop2Node` (legacy COPs) | `saveImage` of the current frame. |
| `hou.LopNode` / `hou.RopNode` with `picture` / `outputimage` / `vm_picture` | The file the node last wrote for the current frame; it does **not** render. EXR and other formats are converted with `$HFS/bin/iconvert`. |

Serialization runs on Houdini's main thread (via `hdefereval` when called off-thread) and removes its temporary files. A LOP/ROP/COP node with no image returns `{path, type, image:null, reason}` instead of a repr preview. HostLink caps a result at about 6 MiB of encoded image. Version marker: `hou._host_img_serializers`. Plain PNG/JPEG/WebP bytes (e.g. `Path(p).read_bytes()`) pass through without these adapters.
