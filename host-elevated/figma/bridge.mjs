import http from "node:http";
import {randomUUID} from "node:crypto";
import {WebSocketServer} from "ws";

// One JSON message per WebSocket text message, in both directions.
export function createBridge({port=9243,host="localhost"}={}){
  const clients=new Map(), sockets=new Set();
  const wss=new WebSocketServer({noServer:true,clientTracking:false,maxPayload:16*1024*1024});
  const server=http.createServer((req,res)=>{res.writeHead(404);res.end();});
  let starting;
  server.on("upgrade",(req,socket,head)=>{
    if(req.url!=="/host-figma"){socket.destroy();return;}
    wss.handleUpgrade(req,socket,head,attach);
  });
  function attach(ws){
    sockets.add(ws);
    let client;
    const pending=new Map();
    ws.on("message",(data,isBinary)=>{
      let msg;
      try{msg=JSON.parse(isBinary?Buffer.from(data).toString("utf8"):data.toString());}
      catch{ws.close(1007,"invalid JSON message");return;}
      if(!msg||typeof msg!=="object")return;
      if(msg.type==="hello"&&typeof msg.session==="string"){
        if(client) return;
        client={session:msg.session,fileKey:msg.fileKey,fileName:msg.fileName,page:msg.page,ws,pending};
        const old=clients.get(client.session);
        if(old)old.ws.terminate();
        clients.set(client.session,client);
      }else if(msg.type==="result"&&client){
        const p=pending.get(msg.id);
        if(p){pending.delete(msg.id);clearTimeout(p.timer);p.resolve(msg);}
      }
    });
    ws.on("error",()=>{});
    ws.on("close",()=>{
      sockets.delete(ws);
      if(client&&clients.get(client.session)===client)clients.delete(client.session);
      for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error("Figma plugin disconnected"));}
      pending.clear();
    });
  }
  return {
    async start(){
      if(server.listening)return server.address().port;
      if(!starting)starting=new Promise((resolve,reject)=>{
        const fail=e=>{server.off("listening",ready);reject(e);};
        const ready=()=>{server.off("error",fail);resolve(server.address().port);};
        server.once("error",fail);server.once("listening",ready);server.listen(port,host);
      }).finally(()=>{starting=null;});
      return starting;
    },
    list(){return [...clients.values()].map(({session,fileKey,fileName,page})=>({session,fileKey,fileName,page}));},
    execute(session,source,timeoutMs=15000){
      const c=clients.get(session);
      if(!c||c.ws.readyState!==c.ws.OPEN)throw Error("Figma plugin is not connected; call figma.open() again");
      const id=randomUUID();
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{c.pending.delete(id);reject(Error("Figma execution timed out; code may still be running"));},timeoutMs);
        c.pending.set(id,{resolve,reject,timer});
        c.ws.send(JSON.stringify({type:"execute",id,source}),err=>{
          if(err){clearTimeout(timer);c.pending.delete(id);reject(err);}
        });
      });
    },
    async close(){for(const s of sockets)s.terminate();if(server.listening)await new Promise(resolve=>server.close(resolve));}
  };
}

