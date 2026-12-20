import fs from "node:fs/promises";
import path from "node:path";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {processServices} from "#host/services.mjs";
import {createBridge} from "./bridge.mjs";
import {listComments} from "./cdp.mjs";
import {discoverCdp, waitForEditor} from "./browser.mjs";

const exec=promisify(execFile);
const PROFILE="host-figma-js";
const pluginFiles=["manifest.json","code.js","ui.html"];
const launchScript=fileURLToPath(new URL("./activate.ps1",import.meta.url));
export default ({host,background,cacheDir}, {exe}={})=>{
  const currentHost=()=>background?.host?.current?.()??host;
  const service=processServices.get("figma-local-bridge-v1",()=>({bridge:createBridge(),activation:null}));
  const bridge=service.bridge;
  const folder=path.join(cacheDir,"plugin");
  const manifest=path.join(folder,"manifest.json");
  async function install(){
    await fs.mkdir(folder,{recursive:true});
    for(const name of pluginFiles)await fs.copyFile(new URL("./plugin/"+name,import.meta.url),path.join(folder,name));
    const runtime=await fs.readFile(new URL("./runtime.js",import.meta.url),"utf8");
    const bootstrap=await fs.readFile(new URL("./plugin/code.js",import.meta.url),"utf8");
    await fs.writeFile(path.join(folder,"code.js"),runtime+"\n"+bootstrap);
    return {manifest,plugin:"Host Figma"};
  }
  async function launch(){
    const binary=exe||process.env.HOST_FIGMA_EXE?.trim()||path.join(process.env.LOCALAPPDATA||"","Figma","Figma.exe");
    await fs.access(binary);
    const child=spawn(binary,[],{detached:true,stdio:"ignore"});
    await new Promise((res,rej)=>{child.once("spawn",res);child.once("error",rej);});
    child.unref();
  }
  async function search(query, hwnd){
    const args=["-NoProfile","-File",launchScript,"-Query",query,"-Hwnd",String(hwnd)];
    const run=()=>exec("powershell.exe",args,{timeout:9000,windowsHide:true});
    try{await run();}
    catch(e){
      // A physical click on the title bar gives Windows permission to focus
      // the app, unlike a posted background mouse event.
      if(!String(e.stderr||e.message).includes("could not be activated"))throw e;
      const w=currentHost().gui.fromHwnd("0x"+Number(hwnd).toString(16));
      const rect=(await w.current()).rect;
      await w.physical.click({x:Math.round(rect.width*0.55),y:24,space:"client"});
      await run();
    }
    return currentHost().gui.fromHwnd("0x"+Number(hwnd).toString(16));
  }
  async function activate({timeoutMs=12000}={}){
    await install();
    const find=()=>exec("powershell.exe",["-NoProfile","-File",launchScript,"-Find"],{timeout:9000,windowsHide:true});
    let hwnd;
    try{hwnd=Number((await find()).stdout.trim());}
    catch(e){
      if(!String(e.stderr||e.message).includes("Figma window not found"))throw e;
      await launch();
      hwnd=Number((await find()).stdout.trim());
    }
    let detail;
    try{
      const w=await search("Host Figma",hwnd);
      try{await w.ui({name:"Host Figma Development"}).invoke();}
      catch{
        // First-time import: Quick Actions -> native Windows file picker.
        const dialog=await search("Import plugin from manifest",hwnd);
        await dialog.ui({name:/^Import plugin from manifest/}).invoke();
        await delay(700);
        await dialog.ui({className:"Edit",automationId:"1148"}).setValue(manifest);
        await dialog.ui({name:"Open",automationId:"1"}).invoke();
        await delay(1000);
        await dialog.ui({name:"Host Figma Development"}).invoke();
      }
      detail="Development plugin activation requested";
    }
    catch(e){detail=String(e.stderr||e.message).trim();}
    const until=Date.now()+timeoutMs;
    while(Date.now()<until){if(bridge.list().length)return;await delay(250);}
    throw Error("Host Figma plugin not connected. Import "+manifest+" using Plugins > Development > Import plugin from manifest, then run Host Figma in the desired document. Activation: "+detail);
  }
  function pick(session){
    const list=bridge.list();
    if(session){const c=list.find(x=>x.session===session||x.fileKey===session);if(!c)throw Error("Figma document not connected: "+session);return c;}
    if(list.length!==1)throw Error("Select a connected document using open({session}) from figma.status().connections");
    return list[0];
  }
  return {
    install,
    async status(){return {manifest,connections:bridge.list()};},
    comments:{list:listComments},
    async open({session,timeoutMs,cdp,url,backend=session?"desktop":"browser"}={}){
      if(!["browser","desktop"].includes(backend))throw Error("Unknown Figma backend: "+backend);
      if(backend==="browser"){
        const h=currentHost();
        const owned=cdp===undefined;
        const page=owned?await discoverCdp(h.cdp,{url}):cdp;
        try{
          const runtime=await waitForEditor(page,{timeoutMs});
          if(owned){
            const old=h.ns.figmaCdp;
            h.ns.figmaCdp=page;
            if(old&&old!==page)await old.close().catch(()=>{});
          }
          h.profiles.register(PROFILE,{language:"javascript",async execute(source,context){return runtime.execute(source,context?.timeoutMs||15000);}});
          return PROFILE;
        }catch(e){if(owned)await page.close().catch(()=>{});throw e;}
      }
      if(cdp!==undefined||url!==undefined)throw Error("CDP and URL options require the browser backend");
      await bridge.start();
      if(!bridge.list().length){
        if(session)throw Error("Figma document not connected: "+session);
        if(!service.activation)service.activation=activate({timeoutMs}).finally(()=>{service.activation=null;});
        await service.activation;
      }
      const c=pick(session);
      currentHost().profiles.register(PROFILE,{
        language:"javascript",
        async execute(source,context){
          return bridge.execute(c.session,String(source),context?.timeoutMs||15000);
        }
      });
      return PROFILE;
    }
  };
};
