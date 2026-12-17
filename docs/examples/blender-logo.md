# Designing Host's own logo with Blender

**Task:** Continue refining a parametric logo in Blender, give the designer direct control over its geometry and lighting, and export assets for web use.

This is a recorded workflow from November 28, 2026, not a prepared demonstration script. It starts with an existing Blender scene and ends at an asset-export milestone within a longer flow.

## Execution trace

Each numbered block pairs one historical `host_apply` payload with its selected output. All calls reuse the flow ID obtained from `README_FIRST()`. The surrounding prose explains decisions and omitted applies; inline omission comments mark shortened source. This is an edited trace, not a replayable script.

**Apply 1** — Discover the available Blender integration and execution profiles.

```js
return {
  blender: host.elevated.doc("blender"),
  profiles: host.profiles.list()
};

/* Output
Blender documentation and a profile catalog containing the already-connected
`host-blender-py` environment.
*/
```

**Apply 2** — Inspect the scene through that profile.

```js
return await host.run({ on: "host-blender-py" }, `
import bpy
print(bpy.data.filepath, bpy.context.scene.name)
print('controls', 'controls' in globals())
print(controls.describe() if 'controls' in globals() else None)
print([(o.name, o.get('module_index'), len(o.data.vertices))
       for o in bpy.context.scene.objects if o.type == 'MESH'])
`);

/* Output (selected stdout)
.../host-logo.blend Host Logo | Triangular Void.002
controls True
{'title': 'Host Logo | Design Controls', 'visible': True, ...}
*/
```

The model and a preliminary control panel already exist. The agent can extend them in place using Blender's native Python API.

> **Apply 3 omitted:** Inspect the mesh coordinates and existing module geometry to determine how the new controls should update the model.

**Apply 4** — Define new control callbacks and register geometry, material, lighting and presentation controls. Retain the implementation source in the Host namespace so it can be reused in later applies.

```js
host.ns.controlSource = `
import bpy, math, json
from mathutils import Vector
from pathlib import Path

scene = bpy.context.scene
# [omitted] Read base geometry and define parameter callbacks.
# [omitted] Construct groups of geometry, material and lighting controls.

controls.show('Host Logo | Geometry & Light', groups, preview='RENDERED')
print(controls.values())
`;
return await host.run({ on: "host-blender-py" }, host.ns.controlSource);

/* Output (selected stdout)
{'band_width': 1.0, 'bridge_a': 2.45, 'spacing': 0.0,
 'inner_albedo': 1.0, 'background': 0.0, 'transparent': True, ...}
*/
```

The control panel is registered in the active Blender session. Its sliders operate on the actual scene, not on a separate mockup.

> **Apply 5 omitted:** Measure geometry alignment, change the band width to 0.85, adjust lighting and render against a black background. Return the rendered image and geometry measurements to the agent.

**Apply 6** — Compare the same scene against a white background.

```js
const r = await host.run({ on: "host-blender-py" }, `
controls.set('background', 1)
bpy.ops.render.render(write_still=False)
bpy.data.images['Render Result']
`);
if (r.status !== 0) return r.stderr;
return await host.observe.image(r.value);

/* Output
PNG image observation (831,298 bytes). The original image is not reproduced here.
*/
```

**Apply 7** — Persist the Python implementation retained in apply 4 and restore the preferred background and lighting settings.

```js
const p = host.ns.controlSource;
return await host.run({ on: "host-blender-py" }, `
from pathlib import Path
root = Path(bpy.data.filepath).parent
(root/'host_logo_controls.py').write_text(${JSON.stringify(p)}, encoding='utf8')
controls.set('background', 0)
controls.set('band_strength', 0)
print(controls.values())
`);

/* Output
Updated control values, including band width 0.85, and the saved control implementation.
The original also prints the panel title and active workspace.
*/
```

Here there are two independent kinds of retained state: host.ns.controlSource belongs to the Host flow, while the Python callbacks and scene objects belong to Blender's live interpreter.

> **Applies 8–108 omitted:** 101 further applies include mirrored logo comparisons, material and lighting studies, panel refinements, snapshot creation and the beginning of connection-failure diagnosis. The human can manipulate the panel directly throughout the interactive design stages; direct human adjustments are not themselves Host applies.

**Apply 109** — Check whether the Blender profile still responds.

```js
return await host.run({ on: "host-blender-py" }, "print(123)");

/* Output (error excerpt)
on "host-blender-py" is not an environment.
*/
```

The connection is unavailable. The agent cannot continue by simply assuming that its application state survived.

> **Applies 110–126 omitted:** Switch to Windows shell profiles, inspect the Blender process and saved snapshots, modify the control integration for safer undo handling, and run a headless restoration test. The agent prepares a recovery implementation before reconnecting.

**Apply 127** — Reconnect to Blender through the Elevated capability.

```js
const b = await host.elevated.load("blender");
return await b.open();

/* Output
`"host-blender-py"`
*/
```

> **Applies 128–130 omitted:** Open the saved model, restore its design state, reinstall the recovered panel, and verify that 45 controls are present in the rendered workspace.

**Apply 131** — Observe the restored interface rather than relying only on the reported control count.

```js
const q = await host.run({ on: "host-blender-py" }, `
from pathlib import Path
shot = Path(bpy.data.filepath).parent/'undo-recovery'/'panel-recovered.png'
bpy.ops.screen.screenshot(filepath=str(shot))
print(shot)
`);
if (q.status !== 0) return q;
return await host.observe.image(
  q.stdout.trim().split(/\r?\n/).pop().replace(/\\/g, "/")
);

/* Output
Actual screenshot returned by this apply.
*/
```

![Recovered Blender workspace with native design controls](../images/logo-design-recovered.png)

The designer again has direct access to geometry, material, lighting and presentation controls. The agent has recovered the application within the same Host flow, although the original application session itself did not survive.

> **Applies 132–199 omitted:** 68 applies investigate optical effects, compare renders, change the geometry and material implementation, and refine the continuous surface and grain across folds.

**Apply 200** — Change the bend geometry, perturb a design parameter, restore it, and verify both the UV mapping and the complete set of control values.

```js
return await host.run({ on: "host-blender-py" }, `
def save_stride_grain_final():
    import bpy, json
    from pathlib import Path
    root = Path(bpy.data.filepath).parent/'continuous-bend-study'
    before = controls.values()
    for o in modules():
        o['host_bend_radius'] = .009
    sync_bends()
    controls.set('bridge_a', before['bridge_a'] + .015)
    controls.set('bridge_a', before['bridge_a'])
    for o in modules():
        me = bpy.data.objects[o['host_bend_source']].data
        assert all((a.uv-b.uv).length < 1e-6
                   for a,b in zip(me.uv_layers['BandUV'].data,
                                  me.uv_layers['BrushingUV'].data))
        assert me.uv_layers.get('FoldDistance') is not None
    assert controls.values() == before
    # [omitted] Redraw, write parameters, save model and print verification.
save_stride_grain_final()
`);

/* Output (selected stdout)
Info: Saved copy as "stride-grain-restored.blend"
48 controls unchanged; stride UV preserved after geometry update; saved ...
*/
```

The agent changes the implementation beneath the interface without losing the design decisions represented by its current parameters.

> **Applies 201–202 omitted:** Inspect the current scene, parameter values and the existing HTML layout study before exporting the new revision.

**Apply 203** — Export the model and a transparent image from Blender. Retain the resulting directory in the Host namespace for the next apply.

```js
const r = await host.run({ on: "host-blender-py" }, `
def export_final_stride():
    # [omitted] Create output directory; save parameters and snapshot.blend.
    # [omitted] Save previous render settings.
    # [omitted] Render both orientations into a transparent 4800 × 2668 PNG.
    # [omitted] Restore render settings and verify unchanged parameters.
    print(study)
export_final_stride()
`);
if (r.status === 0)
  host.ns.finalStrideLayout = r.stdout.trim().split(/\r?\n/).pop();
return r;

/* Output (selected stdout)
Info: Saved copy as "snapshot.blend"
.../current-20261128-075940
*/
```

**Apply 204** — Pass the retained directory to a local Python/Pillow program through PowerShell. The program crops both logo orientations, prepares transparent icons from 16 to 2048 pixels, updates the HTML layout study and produces a comparison image.

```js
const q = await host.run({ on: "windows-pwsh" },
  "@'\n" +
  "from pathlib import Path\n" +
  "from PIL import Image,ImageDraw,ImageFont\n" +
  // [omitted] Python asset preparation and comparison rendering.
  "\n'@ | python - '" + host.ns.finalStrideLayout + "'"
);
console.log(q.stdout);
if (q.status !== 0) return q;
return await host.observe.image(
  host.ns.finalStrideLayout.replace(/\\/g, "/") + "/comparison.png"
);

/* Output
Actual returned comparison image.
*/
```

![Recorded comparison on light and dark backgrounds](../images/logo-design-comparison.png)

**Apply 205** — Open the updated HTML layout study for the user and verify the generated files.

```js
return await host.run({ on: "windows-pwsh" }, `
# [omitted] Resolve the layout and snapshot directories.
Start-Process $p
Get-ChildItem $s -File | Select-Object Name,Length
# [omitted] Check that the new snapshot is present in the HTML.
`);

/* Output
Asset listing including both orientations, the comparison PNG and multiple icon sizes.
The command also requests opening the updated layout in the browser.
*/
```

## What this flow demonstrates

A single agent flow crosses a live Python environment, JavaScript namespace, Windows shells and human-facing application interfaces. The model sees selected evidence and makes decisions between applies. The code handles geometry, processing, rendering and export where those operations naturally belong.

The agent creates both the artifact and the interface through which a person can refine it. When the application connection fails, the same flow can diagnose, recover and continue.

The selected segment contains 205 applies, of which 200 completed without a Host-level exception and 38 recorded media observations. Cumulative recorded apply duration was approximately 424 seconds. These figures are not elapsed design time or a benchmark; they exclude model reasoning, human interaction and work outside Host. The original flow continued beyond this milestone.

[Back to examples](README.md) · [Back to Host](../../README.md)
