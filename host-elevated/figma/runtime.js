function createFigmaRuntime(figma) {
const state = Object.create(null);
const MAX_BYTES = 8 * 1024 * 1024;
const node = id => figma.getNodeByIdAsync(String(id).replace(/-/g, ":"));
const selection = () => figma.currentPage.selection.slice();
const documentState = () => ({fileKey:figma.fileKey || null, fileName:figma.root.name,
  page:{id:figma.currentPage.id,name:figma.currentPage.name},
  selection:selection().map(n=>({id:n.id,name:n.name,type:n.type})), editorType:figma.editorType});
async function screenshot(target, opts={}) {
  if(typeof target==="string")target=await node(target);
  if(target==null)target=selection()[0];
  if(!target)throw Error("No screenshot target; select a node or supply a region");
  const format=String(opts.format||"PNG").toUpperCase();
  if(!["PNG","JPG"].includes(format))throw Error("screenshot supports PNG and JPG");
  const scale=Number(opts.scale??1);
  const padding=Number(opts.padding??0);
  if(!Number.isFinite(scale)||scale<=0||!Number.isFinite(padding)||padding<0)throw Error("Invalid scale or padding");
  const settings={format,constraint:{type:"SCALE",value:scale}};
  const isRegion=typeof target.exportAsync!=="function";
  if(!isRegion&&!opts.context&&!padding)return target.exportAsync(settings);
  const b=isRegion?target:target.absoluteBoundingBox;
  if(!b||![b.x,b.y,b.width,b.height].every(Number.isFinite)||b.width<=0||b.height<=0)throw Error("Invalid screenshot bounds");
  let page=isRegion?figma.currentPage:target;
  while(page&&page.type!=="PAGE")page=page.parent;
  if(!page)throw Error("Target has no page");
  const slice=figma.createSlice();
  try {
    if(slice.parent!==page)page.appendChild(slice);
    slice.x=b.x-padding;slice.y=b.y-padding;
    slice.resize(b.width+2*padding,b.height+2*padding);
    return await slice.exportAsync(settings);
  } finally {slice.remove();}
}
function wire(v,seen=new WeakSet(),depth=0){
  if(v===undefined)return null;
  if(v===null||typeof v==="string"||typeof v==="boolean")return v;
  if(typeof v==="number")return Number.isFinite(v)?v:String(v);
  if(typeof v==="bigint"||typeof v==="function"||typeof v==="symbol")return String(v);
  if(v instanceof ArrayBuffer||ArrayBuffer.isView(v)){
    const b=v instanceof ArrayBuffer?new Uint8Array(v):new Uint8Array(v.buffer,v.byteOffset,v.byteLength);
    const mime=b.length>=8&&b[0]===137&&b[1]===80&&b[2]===78&&b[3]===71?"image/png":
      b.length>=3&&b[0]===255&&b[1]===216&&b[2]===255?"image/jpeg":
      b.length>=12&&b[0]===82&&b[1]===73&&b[2]===70&&b[3]===70&&b[8]===87&&b[9]===69&&b[10]===66&&b[11]===80?"image/webp":null;
    if(mime)return {type:"image",mimeType:mime,bytes:b.length,data:figma.base64Encode(b)};
    return {type:"bytes",bytes:b.length,data:figma.base64Encode(b)};
  }
  if(seen.has(v))return {type:"circular"};
  seen.add(v);
  if(typeof v.id==="string"&&typeof v.type==="string"&&typeof v.name==="string"&&typeof v.getPluginData==="function")return {id:v.id,type:v.type,name:v.name};
  if(depth>=8)return {type:"depth-limit"};
  if(Array.isArray(v))return v.map(x=>wire(x,seen,depth+1));
  const out={};for(const key of Object.keys(v))out[key]=wire(v[key],seen,depth+1);
  return out;
}
function display(v){
  return JSON.stringify(v,(k,x)=>x&&typeof x==="object"&&(x.type==="image"||x.type==="bytes")?{type:x.type,mimeType:x.mimeType,bytes:x.bytes}:x);
}
async function evaluate(source){
  // Compile once, before running anything. Expressions support top-level await;
  // statement bodies use explicit return. Persistent variables live in state.
  let fn;
  const args="state,node,selection,documentState,screenshot";
  try {fn=eval("(async function("+args+"){return (\n"+source+"\n);})");}
  catch(e){if(e.name!=="SyntaxError")throw e;fn=eval("(async function("+args+"){\n"+source+"\n})");}
  return fn(state,node,selection,documentState,screenshot);
}

async function execute(source) {
  try {
    const value=wire(await evaluate(String(source)));
    const result={status:0,stdout:display(value)+"\n",stderr:"",value};
    if(JSON.stringify(result).length>MAX_BYTES)throw Error("Figma result exceeds 8 MiB; use a lower screenshot scale or smaller region");
    return result;
  }catch(e){return {status:1,stdout:"",stderr:String(e.stack||e),error:{name:e.name||"Error",message:String(e.message||e)}};}
}
return {state,node,selection,documentState,screenshot,execute};
}
