# SolidWorks

Windows local SOLIDWORKS, with an embedded headless CPython runtime from [our SwPy fork](https://github.com/psi-cmd/SolidWorks-Python). No IDE, HostLink, or startup add-in is required.

~~~js
const sw = await host.elevated.load("solidworks");
await sw.open();
~~~

~~~text
! host-solidworks-py run r
import os
{"pid": os.getpid(), "document": doc.GetTitle() if doc is not None else None}
! <EOF>
return r.value;
~~~

`open()` connects to one running SOLIDWORKS instance, or starts its normal executable if absent. It loads the already registered runtime if needed, initializes the Python session and registers the flow-local profile. It does **not** download, compile, install, copy dependencies, or register COM. If the environment is not ready, it throws a dependency/connection exception; the Agent can investigate and adapt the environment using ordinary Host operations. No installation API is provided. `status()` queries the current process/runtime, and `inspect(method,args)` exposes SwPy's API exploration services after open. Call open in each new flow; the shared Python namespace named host lives inside SOLIDWORKS and persists across Host flows. The predefined sw, doc and model refresh each run.

## Dependencies and recovery

See `docs/setup/capabilities.md#solidworks` for prerequisites and runtime setup. Use `host.elevated.load("solidworks", {winax: absolutePackageDirectory, exe: absoluteExe})` to override either path. The corresponding environment variables are `HOST_SW_WINAX` and `HOST_SW_EXE`.

Dependency/connection exceptions have a capability-local code (HOST_SW_*) and details: observed failure, relevant paths, version/ABI, and runtime source/release where appropriate. For example HOST_SW_RUNTIME_UNREGISTERED indicates absent CodeBase, HOST_SW_INTEROP_VERSION identifies mismatched local assembly identities, HOST_SW_WINAX_MISSING gives the package path and ABI, HOST_SW_PYTHON_INIT reports native initialization diagnostics. Resolve the actual problem and invoke open again. If startup is incomplete, retry after the application is ready; multiple running instances are not supported. Inspect %LOCALAPPDATA%/HostSolidWorks/logs/swpy.log when loading or initializing fails.

Python executes on SOLIDWORKS's main thread. A timed-out COM call can still execute in SOLIDWORKS; do not blindly retry a mutation. Restart SOLIDWORKS after saving work to change its embedded runtime or Python. Do not manually unload/reload the add-in or load upstream SwPy alongside it. Cached initialization failures may require restart after correcting the environment.

## Python and observations

Use the native SwPy bindings (sw, doc, model, sldworks, swconst, Model, Vec, units, events). See the fork's API guide and installed SOLIDWORKS API help. JSON-compatible last expressions are returned as value; Python exceptions return nonzero status with traceback in stderr. Results support PNG/JPEG/WebP bytes, bytearray, memoryview, io.BytesIO, Pillow images, System.Drawing.Image and active IModelView, including nested values. Use host.observe.image(r.value) for observation. Only the active view can be captured. It is returned as a PNG at its current size without requiring Pillow. Legacy PDMWorks typed casts are excluded.

~~~text
! host-solidworks-py run r
doc.ActiveView
! <EOF>
return await host.observe.image(r.value);
~~~

## Native COM compatibility

The fork automatically uses dispatch arrays for AddRelation, MultiSelect2 and AddSelectionListObjects. Use normal SwPy calls or explicit dispatch_array for other documented special cases. A raw CLR interface bypasses the proxy. Persistent references and safe entities do not restore deleted geometry.

~~~python
from swpy.com import dispatch_array
from swpy.compat import PersistentReference, safe_entity, selection_scope

sketch.RelationManager.AddRelation([point, line], 12)
doc.Extension.MultiSelect2([face1, face2], False, None)
items = dispatch_array([face1, face2])

ref = PersistentReference(doc, feature)
model.rebuild()
feature = ref.resolve()
face = safe_entity(face)

with selection_scope(doc, [face1, face2]) as manager:
    pass  # API that consumes the temporary system selection list
~~~

SW 2026 SP4.1 reproducibly crashed with AddRelation using SAFEARRAY(VT_VARIANT), with or without a preceding coincident relation. SAFEARRAY(VT_DISPATCH) succeeded. Other array inference is unchanged. selection_scope restores the suspended list on normal or exceptional exit; nested scopes and application termination are not covered.
