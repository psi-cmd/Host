import test from "node:test";
import assert from "node:assert/strict";
import {discoverCdp,waitForEditor} from "./browser.mjs";
const a="https://www.figma.com/design/a/Design";
const b="https://www.figma.com/design/b/Other";
function mock(urls){
  const calls=[];
  return {calls,async list(){return urls.map((url,i)=>({url,id:String(i),type:"page"}));},
    async attach(opts){calls.push(["attach",opts]);return opts;},
    async newPage(url){calls.push(["newPage",url]);return {url};}};
}
test("browser discovers a single design without requiring an injected CDP handle",async()=>{
  const c=mock(["https://www.figma.com/files",a]);
  assert.deepEqual(await discoverCdp(c),{pageId:"1"});
  assert.deepEqual(c.calls,[["attach",{pageId:"1"}]]);
});
test("browser opens a requested document or opens home when no Figma tab exists",async()=>{
  const c=mock([]);
  await assert.rejects(()=>discoverCdp(c),/open the desired Design document/);
  assert.deepEqual(c.calls,[["newPage","https://www.figma.com/"]]);
  assert.deepEqual(await discoverCdp(c,{url:a}),{url:a});
  const d=mock([a,b]);
  await assert.rejects(()=>discoverCdp(d),/Multiple Figma design tabs/);
  assert.deepEqual(await discoverCdp(d,{url:a}),{pageId:"0"});
  await assert.rejects(()=>discoverCdp(d,{url:"https://example.com/design/a"}),/Figma design document URL/);
});
test("editor initialization waits for the native API and reports a missing entry point",async()=>{
  let attempts=0;
  const c={async eval(){return ++attempts===1?{exceptionDetails:{text:"Figma editor API unavailable"}}:{result:{value:"a"}};}};
  assert.equal(typeof (await waitForEditor(c,{timeoutMs:1000})).execute,"function");
  await assert.rejects(()=>waitForEditor({async eval(){return {exceptionDetails:{text:"Figma editor API unavailable"}};}},{timeoutMs:0}),/did not expose its native API/);
});
