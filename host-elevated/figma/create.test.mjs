import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import vm from "node:vm";
import {setTimeout as delay} from "node:timers/promises";
import {createBridge} from "./bridge.mjs";

const png=Uint8Array.from([137,80,78,71,13,10,26,10,1,2,3]);

test("plugin expression evaluation, state, nested images and slice cleanup",async()=>{
  let removed=0, bounds, fail=false;
  const page={id:"p",name:"Page",type:"PAGE",selection:[],appendChild(n){n.parent=this;}};
  const target={id:"1:2",name:"Frame",type:"FRAME",parent:page,getPluginData(){return "";},
    absoluteBoundingBox:{x:10,y:20,width:100,height:50},async exportAsync(){return png;}};
  page.selection=[target];
  const sent=[];
  const figma={fileKey:null,root:{name:"Test"},editorType:"figma",currentPage:page,
    showUI(){},ui:{postMessage(v){sent.push(v);}},
    async getNodeByIdAsync(id){return id===target.id?target:null;},
    base64Encode(v){return Buffer.from(v).toString("base64");},
    createSlice(){return {parent:page,resize(w,h){bounds=[this.x,this.y,w,h];},
      async exportAsync(){if(fail)throw Error("export failed");return png;},remove(){removed++;}};}
  };
  const ctx=vm.createContext({figma,__html__:"",Uint8Array,ArrayBuffer});
  // Figma's scoped eval does not see the surrounding lexical scope.
  ctx.eval=s=>vm.runInContext(s,ctx);
  vm.runInContext((await readFile(new URL("./runtime.js",import.meta.url),"utf8"))+"\n"+(await readFile(new URL("./plugin/code.js",import.meta.url),"utf8")),ctx);
  async function run(source){await figma.ui.onmessage({type:"execute",id:"r",source});return sent.at(-1);}
  assert.equal((await run("state.n=41; return state.n;")).value,41);
  assert.equal((await run("state.n+1")).value,42);
  assert.equal((await run("({id:'1:2',name:'Frame',type:'FRAME',width:100})")).value.width,100);
  assert.equal((await run("selection()[0]")).value.id,"1:2");
  const r=await run('return {image:await screenshot("1-2"),n:state.n};');
  assert.equal(r.status,0);
  assert.equal(r.value.image.data,Buffer.from(png).toString("base64"));
  assert.equal(r.value.image.mimeType,"image/png");
  assert.ok(!r.stdout.includes(r.value.image.data));
  assert.equal((await run('await screenshot(selection()[0],{context:true,padding:5})')).status,0);
  assert.deepEqual(bounds,[5,15,110,60]);
  assert.equal(removed,1);
  fail=true;
  assert.equal((await run("await screenshot({x:1,y:2,width:3,height:4})")).status,1);
  assert.equal(removed,2);
});

test("bridge routes replies to pinned sessions and rejects disconnected clients",async t=>{
  const bridge=createBridge({port:0,host:"127.0.0.1"});
  t.after(()=>bridge.close());
  const port=await bridge.start();
  async function client(session){
    const ws=new WebSocket("ws://127.0.0.1:"+port+"/host-figma");
    ws.binaryType="arraybuffer";
    await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej;});
    ws.send(JSON.stringify({type:"hello",session,fileName:session}));
    ws.onmessage=e=>{
      assert.equal(typeof e.data,"string","the bridge sends text messages");
      const msg=JSON.parse(e.data);
      ws.send(JSON.stringify({type:"result",id:msg.id,status:0,value:session+":"+msg.source}));
    };
    return ws;
  }
  const a=await client("a"),b=await client("b");
  t.after(()=>{a.close();b.close();});
  for(let i=0;i<40&&bridge.list().length<2;i++)await delay(25);
  assert.equal(bridge.list().length,2);
  const [x,y]=await Promise.all([bridge.execute("a","one"),bridge.execute("b","two")]);
  assert.equal(x.value,"a:one");
  assert.equal(y.value,"b:two");
  a.close();
  for(let i=0;i<40&&bridge.list().length>1;i++)await delay(25);
  assert.throws(()=>bridge.execute("a","three"),/not connected/);
  assert.equal((await bridge.execute("b","four")).value,"b:four");
});

test("bridge frames one JSON object per WebSocket message, with no newline framing",async t=>{
  const bridge=createBridge({port:0,host:"127.0.0.1"});
  t.after(()=>bridge.close());
  const port=await bridge.start();
  const ws=new WebSocket("ws://127.0.0.1:"+port+"/host-figma");
  t.after(()=>ws.close());
  await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej;});
  const received=[];
  ws.onmessage=e=>{
    received.push(e.data);
    const msg=JSON.parse(e.data);
    // A source with newlines and a value with newlines must survive intact.
    ws.send(JSON.stringify({type:"result",id:msg.id,status:0,value:msg.source+"\n-done\n"}));
  };
  ws.send(JSON.stringify({type:"hello",session:"s",fileName:"f"}));
  for(let i=0;i<40&&bridge.list().length<1;i++)await delay(25);
  const result=await bridge.execute("s","line1\nline2\n");
  assert.equal(result.value,"line1\nline2\n\n-done\n");
  assert.equal(received.length,1);
  assert.equal(typeof received[0],"string");
  assert.ok(!received[0].endsWith("\n"),"no trailing newline framing");
  assert.equal(JSON.parse(received[0]).source,"line1\nline2\n");
});

test("bridge closes a connection that sends a message that is not JSON",async t=>{
  const bridge=createBridge({port:0,host:"127.0.0.1"});
  t.after(()=>bridge.close());
  const port=await bridge.start();
  const ws=new WebSocket("ws://127.0.0.1:"+port+"/host-figma");
  await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej;});
  const closed=new Promise(res=>{ws.onclose=e=>res(e.code);});
  // Two objects joined by a newline are one invalid message, not two.
  ws.send(JSON.stringify({type:"hello",session:"x"})+"\n"+JSON.stringify({type:"hello",session:"y"}));
  assert.equal(await closed,1007);
  assert.equal(bridge.list().length,0);
});
