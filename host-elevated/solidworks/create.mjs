import fs from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { processServices } from "#host/services.mjs";
import { PYTHON_VALUE_SERIALIZER } from "#host/python-value-serializer.mjs";

const exec = promisify(execFile);
const PROFILE = "host-solidworks-py";
export const RUNTIME = Object.freeze({
  repository: "https://github.com/psi-cmd/SolidWorks-Python",
  release: "https://github.com/psi-cmd/SolidWorks-Python/releases",
  progId: "HostSolidWorks.RuntimeProbe2",
  clsid: "{8E2D37B6-524E-49CB-B018-89AC1A56A635}",
});
const here = fileURLToPath(new URL(".", import.meta.url));
const run = (exe,args,opts={}) => exec(exe,args,{windowsHide:true,maxBuffer:16*1024*1024,...opts});
const exists = async p => {try{await fs.access(p);return true;}catch{return false;}};
const quote = s => "'" + String(s).replaceAll("'","''") + "'";

// Capability-local exception contract; Host-wide error conventions are separate.
export function dependencyError(code, reason, action, cause, details={}) {
  const diagnostic = cause ? String(cause.stderr || cause.message || cause).trim().slice(-3000) : undefined;
  const e = new Error(code+": "+reason+(action?"\nAction: "+action:"")+(diagnostic?"\nDetails: "+diagnostic:""));
  e.code = code;
  e.details = {capability:"solidworks",documentation:"solidworks",...details,...(diagnostic?{diagnostic}:{})};
  return e;
}
export function checkCodeBase(file) {
  const uri = "file:///" + file.replaceAll("\\","/");
  if(uri.length>129)throw dependencyError("HOST_SW_CODEBASE_TOO_LONG","COM CodeBase has "+uri.length+" UTF-16 code units; observed SOLIDWORKS 2026 SP4.1 limit is 129.","Register the runtime from a shorter absolute path.",null,{dependency:"COM registration",path:file,expectedMaxLength:129,actualLength:uri.length});
  return uri;
}
export function profileResult(r) {
  return {status:r.ok?0:1,stdout:r.stdout??"",stderr:r.ok?"":String(r.error??"Python execution failed"),value:Object.hasOwn(r,"value")?r.value:(r.result??null),error:null};
}
function runtimeError(code,reason,action,details={},cause) {
  return dependencyError(code,reason,action,cause,{dependency:"swpy-runtime",repository:RUNTIME.repository,release:RUNTIME.release,...details});
}
export default function ({host,background,cacheDir},{exe,winax:winaxOption}={}) {
  const currentHost=()=>background?.host?.current?.()??host;
  const winax=path.resolve(winaxOption||process.env.HOST_SW_WINAX||path.join(cacheDir,"com-client","node_modules","winax"));
  const shared=processServices.get("solidworks-connection:"+cacheDir,()=>({opening:null}));
  let pid;
  const fail=dependencyError;
  async function powershell(cmd) {
    try{return (await run("powershell.exe",["-NoProfile","-Command",cmd])).stdout.trim();}
    catch(e){throw fail("HOST_SW_POWERSHELL","Windows environment discovery failed.","Check Windows PowerShell availability and the current user context.",e,{dependency:"PowerShell"});}
  }
  async function ensureClient() {
    if(process.platform!=="win32"||process.arch!=="x64")throw fail("HOST_SW_PLATFORM","The COM bridge requires Windows x64 Node.","Use a Windows x64 Host.",null,{dependency:"platform",expected:"win32-x64",actual:process.platform+"-"+process.arch});
    if(!await exists(winax))throw fail("HOST_SW_WINAX_MISSING","No winax package found at "+winax+".","Provide a compatible winax package there, via HOST_SW_WINAX, or via load('solidworks',{winax:absolutePackageDirectory}).",null,{dependency:"winax",path:winax,nodeVersion:process.version,nodeABI:process.versions.modules});
    try{await run(process.execPath,["-e","require(process.argv[1])",winax]);}
    catch(e){throw fail("HOST_SW_WINAX_INCOMPATIBLE","winax cannot load under Node ABI "+process.versions.modules+".","Use a compatible Windows x64 native package.",e,{dependency:"winax",path:winax,nodeVersion:process.version,nodeABI:process.versions.modules});}
  }
  async function processes(){
    return JSON.parse(await powershell("ConvertTo-Json -Compress -InputObject @(Get-Process SLDWORKS -ErrorAction SilentlyContinue | Select-Object Id,Path)")||"[]");
  }
  async function binary(){
    const explicit=exe||process.env.HOST_SW_EXE;
    if(explicit){if(await exists(explicit))return path.resolve(explicit);throw fail("HOST_SW_EXE_MISSING","SOLIDWORKS executable not found: "+explicit,"Locate the installed executable.",null,{dependency:"SOLIDWORKS",path:explicit});}
    const raw=await powershell("$k=Get-Item 'Registry::HKEY_CLASSES_ROOT\\SldWorks.Application\\CLSID' -ErrorAction SilentlyContinue; if($k){$c=$k.GetValue(''); $s=Get-Item ('Registry::HKEY_CLASSES_ROOT\\CLSID\\'+$c+'\\LocalServer32') -ErrorAction SilentlyContinue; if($s){$s.GetValue('')}}");
    const match=raw.match(/^"([^"]+)"|^(.+?\.exe)(?:\s|$)/i);
    const file=match&&(match[1]||match[2]);
    if(!file||!await exists(file))throw fail("HOST_SW_EXE_MISSING","No installed SOLIDWORKS executable was found.","Locate SOLIDWORKS or provide HOST_SW_EXE / load('solidworks',{exe:absoluteExe}).",null,{dependency:"SOLIDWORKS",registryValue:raw});
    return file;
  }
  async function activeComReady(waitMs=0){
    // GetActiveObject only queries the ROT; unlike winax activation it never starts an instance.
    const result=await powershell("$until=(Get-Date).AddMilliseconds("+waitMs+"); do { try { $null=[Runtime.InteropServices.Marshal]::GetActiveObject('SldWorks.Application'); 'ready'; break } catch { if((Get-Date) -ge $until){'not-ready'; break}; Start-Sleep -Milliseconds 500 } } while($true)");
    return result==="ready";
  }
  async function registeredRuntime(){
    const registryKey="Registry::HKEY_CLASSES_ROOT\\CLSID\\"+RUNTIME.clsid+"\\InprocServer32";
    const codeBase=await powershell("$k=Get-Item "+quote(registryKey)+" -ErrorAction SilentlyContinue; if($k){$k.GetValue('CodeBase')}");
    if(!codeBase)throw runtimeError("HOST_SW_RUNTIME_UNREGISTERED","No COM CodeBase is registered for "+RUNTIME.progId+".","Prepare the runtime from the fork and register the actual DLL; see its README.",{registryKey});
    let dll;
    try{dll=/^file:/i.test(codeBase)?fileURLToPath(codeBase):path.resolve(codeBase);}
    catch(e){throw runtimeError("HOST_SW_CODEBASE_INVALID","Cannot resolve registered runtime path.","Correct the COM registration.",{registryKey,codeBase},e);}
    checkCodeBase(dll);
    const dir=path.dirname(dll);
    for(const file of [path.basename(dll),"Python.Runtime.dll","python/swpy/_host.py"]){
      const candidate=path.join(dir,file);
      if(!await exists(candidate))throw runtimeError("HOST_SW_RUNTIME_MISSING","Registered runtime is incomplete: "+candidate,"Restore or replace the runtime files.",{path:candidate,codeBase});
    }
    const manifest=path.join(dir,"manifest.json");
    if(await exists(manifest)){
      let m;
      try{m=JSON.parse((await fs.readFile(manifest,"utf8")).replace(/^\uFEFF/,""));}
      catch(e){throw runtimeError("HOST_SW_RUNTIME_MANIFEST","Cannot read runtime manifest.","Check the extracted bundle.",{path:manifest},e);}
      if(!Array.isArray(m.interop)||!m.interop.length)throw runtimeError("HOST_SW_RUNTIME_MANIFEST","The runtime manifest lacks interop assembly identities.","Check the build or release archive.",{path:manifest});
      const files=m.interop.map(identity=>({identity,file:path.join(dir,identity.split(",")[0]+".dll")}));
      for(const item of files)if(!await exists(item.file))throw runtimeError("HOST_SW_INTEROP_MISSING","Required local interop assembly is missing: "+item.file,"Supply the matching assembly from the installed SOLIDWORKS.",{dependency:"SOLIDWORKS interop",path:item.file,expectedIdentity:item.identity});
      const actual=JSON.parse(await powershell("ConvertTo-Json -Compress -InputObject @("+files.map(x=>"[Reflection.AssemblyName]::GetAssemblyName("+quote(x.file)+").FullName").join(";")+")"));
      const mismatch=files.flatMap((x,i)=>x.identity===actual[i]?[]:[{path:x.file,expected:x.identity,actual:actual[i]}]);
      if(mismatch.length)throw runtimeError("HOST_SW_INTEROP_VERSION","Local interop assembly identities do not match the release manifest.","Choose or build a compatible runtime; use matching local interop assemblies.",{dependency:"SOLIDWORKS interop",mismatches:mismatch});
    }
    return dll;
  }
  function com(request,timeoutMs=25000){
    return new Promise((resolve,reject)=>{
      const child=execFile(process.execPath,[path.join(here,"client.cjs")],{windowsHide:true,timeout:timeoutMs,maxBuffer:16*1024*1024,encoding:"utf8"},(err,stdout,stderr)=>{
        if(err)return reject(fail(err.killed?"HOST_SW_COM_TIMEOUT":"HOST_SW_COM_FAILED",err.killed?"COM client timed out; execution may still be running.":"COM bridge failed.","Inspect SOLIDWORKS readiness and %LOCALAPPDATA%/HostSolidWorks/logs/swpy.log. Do not blindly retry mutations or unload CPython.",stderr||err,{dependency:"SOLIDWORKS COM",operation:request.op,pid:request.pid,...(request.dll?{dll:request.dll}:{})}));
        try{resolve(JSON.parse(stdout));}
        catch(e){reject(fail("HOST_SW_COM_RESULT","Invalid COM result.","Inspect the runtime log and compatibility.",e,{operation:request.op,pid:request.pid}));}
      });
      child.stdin.on("error",()=>{});
      child.stdin.end(JSON.stringify({winax,...request}),"utf8");
    });
  }
  async function connect(){
    await ensureClient();
    let active=await processes();
    let dll, launched=false;
    if(!active.length){
      // Validate the existing environment before launching, but do not change it.
      const executable=await binary();
      dll=await registeredRuntime();
      const child=spawn(executable,[],{detached:true,stdio:"ignore",windowsHide:false});
      try{await new Promise((resolve,reject)=>{child.once("spawn",resolve);child.once("error",reject);});}
      catch(e){throw fail("HOST_SW_START_FAILED","Could not launch SOLIDWORKS.","Check the installed executable and user session.",e,{dependency:"SOLIDWORKS",path:executable});}
      child.unref();
      launched=true;
      for(let i=0;i<30&&!active.length;i++){await delay(500);active=await processes();}
    }
    if(active.length!==1)throw fail("HOST_SW_INSTANCE","Expected one SOLIDWORKS process, found "+active.length,"Check application startup and close extra instances after saving work.",null,{dependency:"SOLIDWORKS",processes:active});
    const target=active[0].Id;
    if(!await activeComReady(launched?10000:0))throw fail("HOST_SW_STARTING","SOLIDWORKS is not yet available through the Running Object Table.","Wait for the existing instance to finish startup, including any application dialogs, then retry open().",null,{dependency:"SOLIDWORKS COM",pid:target});
    let status=await com({op:"status",pid:target});
    if(!status.loaded){
      dll=dll||await registeredRuntime();
      status=await com({op:"status",pid:target,dll});
      if(!status.loaded)throw runtimeError("HOST_SW_ADDIN_LOAD","SOLIDWORKS did not publish the COM runtime.","Inspect runtime registration and logs.",{pid:target,path:dll});
    }
    const probe=await com({op:"execute",pid:target,source:"dict(pid=__import__('os').getpid(),python=__import__('sys').base_prefix)"});
    if(!probe.ok||probe.value?.pid!==target)throw runtimeError("HOST_SW_PYTHON_INIT","Embedded Python initialization failed.","Check the registered runtime's python-home.txt, SWPY_PYTHON_HOME or local CPython registrations and the runtime log.",{dependency:"CPython",pid:target,runtimeVersion:status.version,expected:"base Windows x64 CPython 3.11–3.14"},probe.error||"PID mismatch");
    const imageBootstrap=PYTHON_VALUE_SERIALIZER+"\n"+await fs.readFile(path.join(here,"image-bootstrap.py"),"utf8")+"\ninstall()";
    const setup=await com({op:"execute",pid:target,source:"exec("+JSON.stringify(imageBootstrap)+", {'__name__': '_host_solidworks_images'})"});
    if(!setup.ok)throw runtimeError("HOST_SW_SERIALIZER","Image serializer initialization failed.","Inspect runtime compatibility.",{pid:target,runtimeVersion:status.version},setup.error);
    const finalProcesses=await processes();
    if(finalProcesses.length!==1||finalProcesses[0].Id!==target)throw fail("HOST_SW_INSTANCE","SOLIDWORKS process set changed while connecting.","Inspect application startup and extra instances; do not blindly retry.",null,{dependency:"SOLIDWORKS",processes:finalProcesses,pid:target});
    return target;
  }
  return {
    async status(){
      if(process.platform!=="win32"||process.arch!=="x64")return {processes:[],loaded:null};
      const active=await processes();
      if(active.length!==1||!await exists(winax)||!await activeComReady())return {processes:active,loaded:null};
      return com({op:"status",pid:active[0].Id});
    },
    async open(){
      if(!shared.opening)shared.opening=connect().finally(()=>{shared.opening=null;});
      pid=await shared.opening;
      const target=pid;
      currentHost().profiles.register(PROFILE,{language:"python",async execute(source,context){return profileResult(await com({op:"execute",pid:target,source:String(source)},context?.timeoutMs||25000));}});
      return PROFILE;
    },
    async inspect(method,args={}){
      if(!pid)throw Error("Call open() first");
      return com({op:"inspect",pid,method,args});
    },
  };
}
