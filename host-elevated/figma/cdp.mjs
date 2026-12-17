import {readFile} from "node:fs/promises";
const runtimeSource=await readFile(new URL("./runtime.js",import.meta.url),"utf8");
const slot="__hostFigmaRuntimeV1";

async function evaluate(cdp,expression,timeoutMs=15000){
  if(!cdp||typeof cdp.eval!=="function")throw Error("Pass a Host CDP handle for the open Figma document");
  const r=await cdp.eval(expression,{}, {timeoutMs});
  if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text||"Figma CDP evaluation failed");
  if(!r.result||!("value" in r.result))throw Error("Figma CDP evaluation returned no value");
  return r.result.value;
}
const check=`if(!window.figma||typeof window.figma.getNodeByIdAsync!=="function"||!window.figma.currentPage||!window.figma.fileKey)throw Error("Figma editor API unavailable; open a loaded design document");`;
export async function openCdp(cdp){
  const key=await evaluate(cdp,`(()=>{${check}return window.figma.fileKey})()`);
  return {
    async execute(source,timeoutMs){
      return evaluate(cdp,`(async()=>{${check}
        if(window.figma.fileKey!==${JSON.stringify(key)})throw Error("Figma CDP document changed; call open({cdp}) again");
        ${runtimeSource}
        const slot=${JSON.stringify(slot)};
        if(!globalThis[slot]||globalThis[slot].fileKey!==window.figma.fileKey)globalThis[slot]={fileKey:window.figma.fileKey,runtime:createFigmaRuntime(window.figma)};
        return globalThis[slot].runtime.execute(${JSON.stringify(String(source))});
      })()`,timeoutMs);
    }
  };
}
export async function listComments(cdp,{nodeId,resolved}={}){
  return evaluate(cdp,`(()=>{${check}
    const root=document.querySelector('[aria-label="Comments on canvas"]');
    if(!root)throw Error("Figma comments overlay unavailable");
    let fiber=root[Object.keys(root).find(k=>k.startsWith("__reactFiber"))];
    while(fiber&&!Array.isArray(fiber.memoizedProps?.threads))fiber=fiber.return;
    if(!fiber)throw Error("Figma comment thread model unavailable");
    const props=fiber.memoizedProps;
    if(props.pageId!==window.figma.currentPage.id)throw Error("Figma comment model has not synchronized with current page");
    const options=${JSON.stringify({nodeId,resolved})};
    const message=c=>(c.message_meta??[]).map(p=>p.t??"").join("");
    return {fileKey:window.figma.fileKey,pageId:props.pageId,scope:"loaded-current-page",threads:props.threads.map(t=>{
      const c=t.comments?.[0];if(!c)throw Error("Unexpected Figma comment thread structure");
      const m=c.client_meta??{};
      return {id:t.id,uuid:t.uuid,number:c.order_id,text:message(c),messageMeta:c.message_meta,author:c.user?.handle,createdAt:c.created_at,resolved:!!c.resolved_at,nodeId:m.node_id??null,stablePath:m.stable_path??null,offset:m.node_offset??null,position:t.canvasPosition??null,replies:t.comments.slice(1).map(r=>({id:r.id,text:message(r),messageMeta:r.message_meta,author:r.user?.handle,createdAt:r.created_at}))};
    }).filter(t=>(options.nodeId===undefined||t.nodeId===options.nodeId)&&(options.resolved===undefined||t.resolved===options.resolved))};
  })()`);
}
