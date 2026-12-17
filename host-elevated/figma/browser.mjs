import {setTimeout as delay} from "node:timers/promises";
import {openCdp} from "./cdp.mjs";

const HOME="https://www.figma.com/";
function figmaUrl(value){
  try{const u=new URL(value);return u.protocol==="https:"&&(u.hostname==="www.figma.com"||u.hostname==="figma.com")?u:null;}
  catch{return null;}
}
function fileKey(value){return figmaUrl(value)?.pathname.match(/^\/(?:design|file)\/([^/]+)/)?.[1]??null;}
export async function discoverCdp(cdp,{url}={}){
  if(url!==undefined&&!fileKey(url))throw Error("Pass a Figma design document URL to open({url})");
  const pages=(await cdp.list()).filter(p=>p.type==="page"&&figmaUrl(p.url));
  const editors=pages.filter(p=>fileKey(p.url));
  if(url){
    const matches=editors.filter(p=>fileKey(p.url)===fileKey(url));
    if(matches.length===1&&matches[0].url===url)return cdp.attach({pageId:matches[0].id});
    return cdp.newPage(url);
  }
  if(editors.length===1)return cdp.attach({pageId:editors[0].id});
  if(editors.length>1)throw Error("Multiple Figma design tabs; pass open({url}) or open({cdp}). "+JSON.stringify(editors.map(({id,title,url})=>({id,title,url}))));
  if(!pages.length)await cdp.newPage(HOME);
  throw Error("Figma browser is open. Log in if needed and open the desired Design document, then retry open(), or pass its URL to open({url}).");
}
export async function waitForEditor(cdp,{timeoutMs=8000}={}){
  const until=Date.now()+Math.max(0,timeoutMs);
  let last;
  do{
    try{return await openCdp(cdp);}
    catch(e){last=e;if(!String(e.message).includes("Figma editor API unavailable"))throw e;}
    if(Date.now()>=until)break;
    await delay(Math.min(250,Math.max(0,until-Date.now())));
  }while(true);
  throw Error("Figma Design editor did not expose its native API. Check that the document is loaded and online; retry or use open({backend:'desktop'}). "+last.message);
}
