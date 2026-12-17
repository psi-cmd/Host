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

Runtime source: https://github.com/psi-cmd/SolidWorks-Python

Releases: https://github.com/psi-cmd/SolidWorks-Python/releases

- Windows x64 Node, SOLIDWORKS, .NET Framework 4.8+, base x64 CPython 3.11–3.14, native winax compatible with the running Node ABI. Only CPython 3.11.9 and SOLIDWORKS 2026 SP4.1 are tested locally.
- No fixed runtime version is required. Version() is diagnostic; actual execution and serializer initialization determine compatibility. Tested release: 0.2.0.3. COM ProgID HostSolidWorks.RuntimeProbe2, CLSID {8E2D37B6-524E-49CB-B018-89AC1A56A635}. The DLL and Python.Runtime.dll, python/swpy/ package and matching local SOLIDWORKS interop assemblies must be available next to one another. The DLL path comes from its COM InprocServer32 CodeBase registration. It is not hard-coded by Host. Register for the current user; SOLIDWORKS runs non-elevated as that user.
- Use a short runtime directory; SW 2026 SP4.1 empirically loads CodeBase values up to 129 UTF-16 units including file:///. The fork's README describes the runtime layout, ordinary build commands, optional archive creation, and registration utility. The agent may use an existing runtime, obtain a release, build the source or adapt it as needed. Archives include a manifest of the exact required interop assembly identities and exclude CPython and SolidWorks proprietary interop binaries. If a manifest is present beside the registered DLL, open checks its required local assemblies when loading the add-in; do not assume other SW versions are compatible.
- CPython discovery is performed inside the runtime: adjacent python-home.txt (base Python home), SWPY_PYTHON_HOME, then PEP 514 registration. Fix the actual environment rather than passing Python installation options to open.
- winax is looked up via load('solidworks',{winax:absolutePackageDirectory}), HOST_SW_WINAX, or the capability cache com-client/node_modules/winax. Host never implicitly installs/compiles it. winax 3.6.10 with Node 22.22.0/ABI 127 is tested locally. exe may be supplied via load('solidworks',{exe:absoluteExe}) or HOST_SW_EXE; otherwise use the installed COM LocalServer32 path when launching.
- Dependency/connection exceptions have a capability-local code (HOST_SW_*) and details: observed failure, relevant paths, version/ABI, and runtime source/release where appropriate. Host's existing failure mechanism propagates them. For example HOST_SW_RUNTIME_UNREGISTERED indicates absent CodeBase, HOST_SW_INTEROP_VERSION identifies mismatched local assembly identities, HOST_SW_WINAX_MISSING gives the package path and ABI, HOST_SW_PYTHON_INIT reports native initialization diagnostics. Resolve the actual problem and invoke open again. If startup is incomplete, retry after the application is ready; multiple running instances are not supported. Inspect %LOCALAPPDATA%/HostSolidWorks/logs/swpy.log when loading or initializing fails.

Python executes on SOLIDWORKS's main thread. A timed-out COM call can still execute in SOLIDWORKS; do not blindly retry a mutation. Restart SOLIDWORKS after saving work to change its embedded runtime or Python. Do not manually unload/reload the add-in or load upstream SwPy alongside it. Cached initialization failures may require restart after correcting the environment.

## Python and observations

Use the native SwPy bindings (sw, doc, model, sldworks, swconst, Model, Vec, units, events). See the fork's API guide and installed SOLIDWORKS API help. JSON-compatible last expressions are returned as value; Python exceptions return nonzero status with traceback in stderr. The shared Host serializer supports PNG/JPEG/WebP bytes, bytearray, memoryview, io.BytesIO, Pillow images, System.Drawing.Image and active IModelView, including nested values. Use host.observe.image(r.value) for observation. IModelView uses SaveBMP and System.Drawing PNG encoding at current view size; no Pillow dependency. Non-active views are rejected. open installs this serializer into the existing Python session without restarting or clearing state. Legacy PDMWorks typed casts are excluded.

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

SW 2026 SP4.1 reproducibly crashed with AddRelation using SAFEARRAY(VT_VARIANT), with or without a preceding coincident relation. SAFEARRAY(VT_DISPATCH) succeeded. Other array inference is unchanged. selection_scope restores the suspended list on normal or exceptional exit; nested scopes and application termination are not covered. See the fork for regression tests.
