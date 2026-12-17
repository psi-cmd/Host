// Host Figma: native Plugin API realm. runtime.js is prepended at install.
const {documentState,execute}=createFigmaRuntime(figma);
const session=Date.now().toString(36)+"-"+Math.random().toString(36).slice(2);
const hello=()=>figma.ui.postMessage({type:"hello",session,...documentState()});
figma.showUI(__html__,{width:220,height:48,themeColors:true});
figma.ui.onmessage=async msg=>{
  if(msg.type==="ready"){hello();return;}
  if(msg.type!=="execute")return;
  figma.ui.postMessage({type:"result",id:msg.id,...await execute(msg.source)});
};
hello();
