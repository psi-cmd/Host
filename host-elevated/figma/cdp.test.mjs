import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {openCdp,listComments} from "./cdp.mjs";

function fakePage(){
  const page={id:"34:3",name:"Page",type:"PAGE",selection:[]};
  const figma={fileKey:"fileA",root:{name:"Design"},editorType:"figma",currentPage:page,
    async getNodeByIdAsync(id){return {id,name:"Frame",type:"FRAME",getPluginData(){return "";},
      async exportAsync(){return Uint8Array.from([137,80,78,71,13,10,26,10,1]);}};},
    base64Encode(v){return Buffer.from(v).toString("base64");}};
  const model={pageId:page.id,threads:[{id:"a",uuid:"u",canvasPosition:{x:100,y:200},comments:[{order_id:"1",message_meta:[{t:"hello"}],client_meta:{node_id:"1:2",node_offset:{x:3,y:4},stable_path:["1:2"]},resolved_at:null,user:{handle:"Reviewer"}},{id:"reply",message_meta:[{t:"reply"}]}]}]};
  let root={__reactFiber$dynamic:{memoizedProps:{},return:{memoizedProps:model}}};
  const ctx=vm.createContext({figma,Uint8Array,ArrayBuffer,document:{querySelector(){return root;}}});
  ctx.window=ctx;
  const cdp={async eval(expression){try{return {result:{value:JSON.parse(JSON.stringify(await vm.runInContext(expression,ctx)))}};}catch(e){return {exceptionDetails:{text:e.message}};}}};
  return {cdp,figma,model,removeOverlay(){root=null;}};
}
test("CDP reuses the native runtime helpers, state and image wire format",async()=>{
  const {cdp,figma}=fakePage();
  const backend=await openCdp(cdp);
  assert.equal((await backend.execute("state.n=41; return state.n")).value,41);
  assert.equal((await backend.execute("state.n+1")).value,42);
  const r=await backend.execute("return {node:await node('1-2'),image:await screenshot('1-2')}");
  assert.equal(r.status,0);
  assert.deepEqual(r.value.node,{id:"1:2",name:"Frame",type:"FRAME"});
  assert.equal(r.value.image.mimeType,"image/png");
  assert.ok(!r.stdout.includes(r.value.image.data));
  assert.equal((await backend.execute("throw Error('example')")).status,1);
  figma.fileKey="other";
  await assert.rejects(()=>backend.execute("state.n"),/document changed/);
});
test("comments use loaded current-page data, filters and distinguish empty from missing",async()=>{
  const {cdp,model,removeOverlay}=fakePage();
  const r=await listComments(cdp,{nodeId:"1:2",resolved:false});
  assert.equal(r.scope,"loaded-current-page");
  assert.equal(r.threads[0].text,"hello");
  assert.deepEqual(r.threads[0].offset,{x:3,y:4});
  assert.equal(r.threads[0].replies[0].text,"reply");
  assert.equal((await listComments(cdp,{nodeId:"other"})).threads.length,0);
  model.threads=[];
  assert.equal((await listComments(cdp)).threads.length,0);
  removeOverlay();
  await assert.rejects(()=>listComments(cdp),/overlay unavailable/);
});
