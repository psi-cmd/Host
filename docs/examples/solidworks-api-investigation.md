# Investigating and extending the SolidWorks API

On December 4, 2026, an agent investigated missing operations in SolidWorks-Python. The flow combines native COM experiments, Python wrapper development, add-in deployment and targeted regression tests. All 35 applies completed at the Host-call level, but individual CAD operations could still fail.

## Execution trace

Each numbered block pairs one historical `host_apply` payload with its selected output. All calls reuse the flow ID obtained from `README_FIRST()`. The surrounding prose explains decisions and omitted applies. Source and output are abridged, and private identifiers and paths are replaced by placeholders. This is an edited trace, not a replayable script.

**Apply 1** — Connect to the live CAD runtime and inspect native interop signatures.

```js
host.workspace.set({on: "windows-bash", cwd: repository});
host.ns.s = await host.elevated.load("solidworks");
await host.ns.s.open();

! host-solidworks-py run r
import System
a = next(a for a in System.AppDomain.CurrentDomain.GetAssemblies()
         if a.GetName().Name == "SolidWorks.Interop.sldworks")
# [omitted] Enumerate native sketch interfaces and method signatures.
! <EOF>
// [omitted] Return probe results.

/* Output (selected stdout)
ISketchManager SketchTrim [('Option', 'Int32'), ('X', 'Double'),
                           ('Y', 'Double'), ('Z', 'Double')] Boolean
ISketchManager SketchExtend [('X', 'Double'), ('Y', 'Double'),
                             ('Z', 'Double')] Boolean
...
*/
```

**Apply 2** — Probe actual sketch behavior using temporary documents.

```js
! host-solidworks-py run r
from swpy import build as b
import traceback

def probe(name, fn):
    p = Model(sw.NewPart())
    try: print(name, fn(p))
    except Exception: print(name, traceback.format_exc())
    finally: sw.CloseDoc(p.title)

# [omitted] Define split, trim, extend and slot geometry probes.
for n,f in [("split",split),("trim",trim),("extend",extend),("slot",slot)]:
    probe(n,f)
! <EOF>
return r;

/* Output (selected stdout)
trim result False [(0, 0.015), (0, 0.02)]
extend result True [(0, 0.04), (0, 0.02)]
slot 3785.3981633974477
*/
```

Sketch trimming and extending have different observed outcomes. The agent uses measured segment geometry and volume as evidence rather than treating a successful Host call as a successful CAD operation.

> **Applies 3–17 omitted:** Continue native API experiments, patch build/model/geometry modules, rebuild the add-in and reconnect to the updated runtime.

**Apply 18** — Validate selected face-offset, feature-edit and helix cases.

```js
! windows-pwsh run r
$env:SWPY_ADDIN_DLL="$env:LOCALAPPDATA/Host/sw/rt17/HostSolidWorks.Runtime.Probe2.dll"
python -m pytest tests/test_build.py -q -k 'test_offset_faces or test_feature_edit_and_suppress or test_helix' --disable-warnings
! <EOF>
return r;

/* Output (selected stdout and status)
4 passed, 121 deselected in 11.75s
status: 0
*/
```

> **Applies 19–20 omitted:** Investigate packed arguments, knot vectors and rational control-point conventions of the native B-spline API.

**Apply 21** — Evaluate rational curves and surfaces directly in the live modeler.

```js
! host-solidworks-py run r
cv = m.CreateBsplineCurve(
    pack(4,3,3,0), kn,
    Array[Double]([.01,0.,0.,1., .01,.01,0.,w, 0.,.01,0.,1.]))
print("cartesian rational", cv.Evaluate2(.5,0)[:3])

# [omitted] Construct the corresponding rational surface and sheet.
print("rational surface", sf.Evaluate(.5,.5,0,0)[:3])
print("sheet area", sum(x.GetArea() for x in q.GetFaces()))
! <EOF>
return r;

/* Output (selected stdout)
cartesian rational [0.007071067811865475, 0.007071067811865475, 0.0]
rational surface [0.007071067811865475, 0.007071067811865475, 0.015000000000000001]
sheet area 0.0004712325669740328
*/
```

The modeler, packing helper, weight and knots were initialized in earlier applies. Evaluated coordinates establish the native geometry convention directly.

> **Applies 22–32 omitted:** Incorporate the findings into the wrapper, investigate dispatch arrays, selection marks and additional feature operations, rebuild and deploy the next runtime.

**Apply 33** — Run the next regression group against the deployed add-in.

```js
! windows-pwsh run r
$env:SWPY_ADDIN_DLL="$env:LOCALAPPDATA/Host/sw/rt18/HostSolidWorks.Runtime.Probe2.dll"
python -m pytest tests/test_build.py -q -k 'test_thin_extrude or test_delete_faces or test_draft_faces or test_double_distance_chamfer' --disable-warnings
! <EOF>
return r;

/* Output (selected stdout and status)
5 passed, 127 deselected in 18.63s
status: 0
*/
```

> **Apply 34 omitted:** Run the sketch-segment, slot and fully-define regression group: 6 passed, 126 deselected.

**Apply 35** — Run a final targeted regression group and check for leftover test documents.

```js
! windows-pwsh run r
$env:SWPY_ADDIN_DLL="$env:LOCALAPPDATA/Host/sw/rt18/HostSolidWorks.Runtime.Probe2.dll"
python -m pytest tests/test_build.py -q -k 'test_direct_body_edit or test_offset_faces or test_feature_edit_and_suppress or test_helix' --disable-warnings
! <EOF>

! host-solidworks-py run q
{"docs":sw.GetDocumentCount()}
! <EOF>

return {pytest:r,documents:q.value};

/* Output (selected output)
pytest: 5 passed, 127 deselected in 15.05s; status=0
documents: { "docs": 0 }
*/
```

## What this flow demonstrates

The agent moves between a native CAD interpreter, repository operations, builds and actual geometry verification without creating separate agent-specific tools for every CAD feature. The results establish targeted coverage, not complete SolidWorks-Python coverage.

[Back to examples](README.md) · [Back to Host](../../README.md)
