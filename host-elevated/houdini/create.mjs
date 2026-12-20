import { HostError } from "#host/errors.mjs";
import { localGatewayOrigin, localTokenFile } from "#local-token";

export default ({host,background,cacheDir},{exe}={})=>{
 const H=()=>background?.host?.current?.()??host;
 const profile="houdini-py";
 const SER=String.raw`import hou, threading, tempfile, os, struct, zlib, subprocess
from pathlib import Path
try:
    import hdefereval
except ImportError:
    hdefereval = None

_HOST_IMG_VERSION = 1
_IMG_EXT = {'.png', '.jpg', '.jpeg', '.webp'}


def _host_main(fn, *a):
    if hdefereval is None or threading.current_thread() is threading.main_thread():
        return fn(*a)
    return hdefereval.executeInMainThreadWithResult(fn, *a)


def _host_png(w, h, ch, rows):
    ct = {1: 0, 2: 4, 3: 2, 4: 6}[ch]
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    raw = b''.join(b'\x00' + r for r in rows)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, ct, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))


def _host_file_image(path):
    """Read an image file; non PNG/JPEG/WebP (e.g. EXR) is converted with Houdini's iconvert."""
    p = Path(path)
    if not p.exists():
        return None
    if p.suffix.lower() in _IMG_EXT:
        return p.read_bytes()
    iconv = Path(hou.text.expandString('$HFS')) / 'bin' / ('iconvert.exe' if os.name == 'nt' else 'iconvert')
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / 'conv.png'
        subprocess.run([str(iconv), str(p), str(out)], check=True, capture_output=True)
        return out.read_bytes()


def _host_layer_png(layer):
    import numpy as np
    w, h = layer.bufferResolution()
    ch = layer.channelCount()
    data = layer.allBufferElements()
    if isinstance(data, (bytes, bytearray, memoryview)):
        a = np.frombuffer(data, dtype=np.int32 if layer.storesIntegers() else np.float32)
    else:
        a = np.asarray(data)
    a = a.astype(np.float32).reshape(h, w, ch)
    if layer.storesIntegers():                      # ID layers: normalise for viewing
        m = float(np.abs(a).max()) or 1.0
        a = a / m
    else:                                           # linear -> sRGB on colour channels
        c = min(ch, 3) if ch != 2 else 1
        x = np.clip(a[..., :c], 0, None)
        a[..., :c] = np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.power(x, 1 / 2.4) - 0.055)
    a = (np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8)[::-1]   # buffer origin is bottom-left
    return _host_png(w, h, ch, [a[i].tobytes() for i in range(h)])


def _host_viewer_png(viewer):
    vp = viewer.curViewport()
    try:
        sz = vp.size(); w, h = int(sz[2]), int(sz[3])
    except Exception:
        w, h = 960, 540
    s = viewer.flipbookSettings().stash()
    f = hou.frame()
    s.frameRange((f, f)); s.outputToMPlay(False); s.useResolution(True); s.resolution((max(w, 16), max(h, 16)))
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / 'view.png'
        s.output(str(p))
        viewer.flipbook(vp, s)
        return p.read_bytes()


def _host_node_info(node, reason):
    return {'path': node.path(), 'type': node.type().name(), 'image': None, 'reason': reason}


def _host_ser_viewer(v):
    return _host_main(_host_viewer_png, v)


def _host_ser_layer(layer):
    return _host_main(_host_layer_png, layer)


def _host_ser_copnode(node):
    def run():
        for i, t in enumerate(node.outputDataTypes()):   # e.g. Mono / RGB / RGBA / UV / ID / VDB / Geometry
            if str(t).lower() in ('vdb', 'geometry', 'sdf'):
                continue
            try:
                lay = node.layer(i)
            except Exception:
                continue
            if lay is not None and hasattr(lay, 'bufferResolution'):
                return _host_layer_png(lay)
        return _host_node_info(node, 'no image-layer output')
    return _host_main(run)


def _host_ser_cop2(node):
    def run():
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / 'cop2.png'
            f = hou.frame()
            node.saveImage(str(p), (f, f))
            return p.read_bytes()
    return _host_main(run)


def _host_ser_render(node):
    """Karma / USD Render LOP or ROP: the image it last wrote for the current frame (does not render)."""
    def run():
        for name in ('picture', 'outputimage', 'vm_picture'):
            parm = node.parm(name)
            if parm is not None and parm.eval():
                img = _host_file_image(parm.eval())
                return img if img is not None else _host_node_info(node, 'output not rendered yet: ' + parm.eval())
        return _host_node_info(node, 'no image output parameter')
    return _host_main(run)


def _host_register_image_serializers():
    hl = globals().get('__hostlink__')
    if hl is None or getattr(hou, '_host_img_serializers', 0) >= _HOST_IMG_VERSION:
        return False
    hl.register_serializer(hou.SceneViewer, _host_ser_viewer)
    if hasattr(hou, 'ImageLayer'):
        hl.register_serializer(hou.ImageLayer, _host_ser_layer)
    if hasattr(hou, 'CopNode'):
        hl.register_serializer(hou.CopNode, _host_ser_copnode)
    if hasattr(hou, 'Cop2Node'):
        hl.register_serializer(hou.Cop2Node, _host_ser_cop2)
    hl.register_serializer(hou.LopNode, _host_ser_render)
    hl.register_serializer(hou.RopNode, _host_ser_render)
    hou._host_img_serializers = _HOST_IMG_VERSION
    return True


_host_register_image_serializers()
`;
 let serReady=false;
 async function ensureSerializers(){const r=await H().run({on:profile,timeoutMs:20000},SER+"\nhou._host_img_serializers");if(r.status!==0)throw Error(r.stderr||"serializer registration failed");serReady=true;return r.value}
 const ready=()=>H().profiles.list().some(p=>p.on===profile&&p.connected&&p.language==="python");
 const startupSource=()=>`import hou, hdefereval, urllib.request
def __hostlink_dispatch__(callback):
    hdefereval.executeDeferred(callback)
if not getattr(hou, "_host_houdini_namespace", None):
    ns={"__name__":"__host_houdini__","hou":hou,"__hostlink_dispatch__":__hostlink_dispatch__}
    _host_request=urllib.request.Request(${JSON.stringify(localGatewayOrigin()+"/host-link/exec.py?profile=houdini-py")},headers={"Authorization":"Bearer "+open(${JSON.stringify(localTokenFile())},encoding="utf-8").read().strip()})
    with urllib.request.urlopen(_host_request,timeout=2) as response:
        exec(response.read(),ns,ns)
    hou._host_houdini_namespace=ns
    exec(compile(${JSON.stringify(SER)},"host_img_serializers","exec"),ns,ns)
`;
 const capture=`import hou, threading, hdefereval, tempfile, toolutils
from pathlib import Path
def _host_capture_view(w,h):
    v=toolutils.sceneViewer()
    if v is None: raise RuntimeError("No Scene Viewer")
    s=v.flipbookSettings().stash()
    f=hou.frame()
    s.frameRange((f,f)); s.outputToMPlay(False)
    s.useResolution(True); s.resolution((w,h))
    with tempfile.TemporaryDirectory() as tmp:
        p=Path(tmp)/"preview.png"
        s.output(str(p))
        v.flipbook(v.curViewport(),s)
        try:
            from PySide6.QtGui import QImage, QPainter, QColor
            from PySide6.QtCore import QByteArray, QBuffer, QIODevice
        except ImportError:
            from PySide2.QtGui import QImage, QPainter, QColor
            from PySide2.QtCore import QByteArray, QBuffer, QIODevice
        src = QImage(str(p))
        if src.isNull(): raise RuntimeError("Flipbook did not produce a readable image")
        dst = QImage(src.size(), getattr(QImage, "Format", QImage).Format_RGB32)
        dst.fill(QColor("black"))
        painter = QPainter(dst)
        painter.drawImage(0, 0, src)
        painter.end()
        data = QByteArray()
        buf = QBuffer(data)
        buf.open(getattr(QIODevice, "OpenModeFlag", QIODevice).WriteOnly)
        if not dst.save(buf, "PNG"): raise RuntimeError("PNG encoding failed")
        return bytes(data)
def host_capture_view(w,h):
    if threading.current_thread() is threading.main_thread():
        return _host_capture_view(w,h)
    return hdefereval.executeInMainThreadWithResult(_host_capture_view,w,h)
`;
 // A cold start of Houdini 22 takes about 45-50 s, longer than one Host apply.
 // open() waits up to WAIT_MS per call; while the launched process is still
 // starting it reports HOUDINI_STARTING instead of launching a second copy.
 const WAIT_MS=20000;
 let pending,starting=null;
 const delay=ms=>new Promise(r=>setTimeout(r,ms));
 async function connected(){if(!serReady){try{await ensureSerializers()}catch{}}return profile}
 async function waitForProfile(){
    const until=Date.now()+WAIT_MS;
    while(Date.now()<until){
      if(ready()){starting=null;return connected()}
      if(starting.exit){const {code,signal}=starting.exit;starting=null;throw new HostError("HOUDINI_EXITED","Houdini exited during startup ("+(signal||"code "+code)+") before houdini-py connected. Check that it starts by hand, then call open() again.",{details:{code,signal}})}
      await delay(200);
    }
    const elapsedMs=Date.now()-starting.since;
    throw new HostError("HOUDINI_STARTING","Houdini is still starting ("+Math.round(elapsedMs/1000)+" s since launch); call open() again. A cold start of Houdini 22 takes about 45-50 s.",{details:{elapsedMs}});
 }
 async function findExe(){
    const chosen=exe||process.env.HOST_HOUDINI_EXE?.trim();
    if(chosen)return chosen;
    const fs=await import("node:fs/promises"),path=await import("node:path");
    const root=path.join(process.env.ProgramFiles||"C:/Program Files","Side Effects Software");
    let names=[];try{names=await fs.readdir(root)}catch{}
    for(const v of names.filter(n=>/^Houdini\s+\d/i.test(n)).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}))){
      const p=path.join(root,v,"bin","houdini.exe");try{await fs.access(p);return p}catch{}
    }
    throw new HostError("HOUDINI_EXE_MISSING","Houdini not found under "+root+". Set HOST_HOUDINI_EXE in secrets.env or pass { exe: absolutePath } to host.elevated.load(\"houdini\", ...); see docs/agent-setup/capabilities.md.",{details:{searched:root}});
 }
 async function launch(){
    const fs=await import("node:fs/promises"),path=await import("node:path"),{spawn}=await import("node:child_process");
    const binary=await findExe();
    await fs.mkdir(cacheDir,{recursive:true});
    const file=path.join(cacheDir,"host_houdini.py");await fs.writeFile(file,startupSource(),"utf8");
    const child=spawn(binary,["waitforui",file],{detached:true,stdio:"ignore"});
    await new Promise((res,rej)=>{child.once("spawn",res);child.once("error",rej)});child.unref();
    const state={since:Date.now(),exit:null};child.once("exit",(code,signal)=>{state.exit={code,signal}});
    starting=state;
 }
 async function open(){
    if(ready())return connected();
    if(!starting)await launch();
    return waitForProfile();
 }
 return {ready,startupSource,open(){if(!pending)pending=open().finally(()=>pending=null);return pending},serializers:ensureSerializers,async viewport({width=960,height=540}={}){if(!ready())throw Error("Open Houdini first");if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width*height>4000000)throw Error("Invalid dimensions");const r=await H().run({on:profile,timeoutMs:20000},capture+"\nhost_capture_view("+width+","+height+")");if(r.status!==0||r.value?.type!=="image")throw Error(r.stderr||"No image returned");return r.value}};
}
