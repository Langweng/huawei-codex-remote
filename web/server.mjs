import { createServer } from 'node:http';
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { HistoryError, modelSettings } from './history.mjs';
import { readProjectImage } from './images.mjs';
import { normalizeQuestions,parseReply,formatReply } from './questions.mjs';
import { homedir } from 'node:os';
import { basename, sep } from 'node:path';

function publicThread(thread) {
  const home=homedir(), path=thread.cwd;
  const cwd=path===home?'~':path?.startsWith(home+sep)?'~'+path.slice(home.length):path;
  return {...thread,cwd};
}

const assets = new Map([['/', 'index.html'], ['/ui.css', 'ui.css'], ['/ui.js', 'ui.js'], ['/rich.js','rich.js']].map(([key, file]) => [
  key, [file.endsWith('css') ? 'text/css' : file.endsWith('js') ? 'text/javascript' : 'text/html', new URL(file, import.meta.url)]
]));
const headers = {
  'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', 'X-Frame-Options':'DENY',
  'Referrer-Policy':'no-referrer', 'Cross-Origin-Resource-Policy':'same-origin',
  'Content-Security-Policy':"default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()'
};
const secret = () => randomBytes(32).toString('base64url');
const same = (a,b) => typeof a==='string' && !!b && Buffer.byteLength(a)===Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
function clean(s){return String(s ?? '').replace(CONTROL,'�');}

export function createService(makeBridge, port=18427, {project=process.cwd(),preview='',catalog,history=true}={}) {
  let pairCode='', deadline=0, tries=0, token='', lastUse=Date.now(), closed=false;
  let bridge, epoch=0, rev=0, busy=false, status='', messages=[], pending=new Map();
  const requests=new Set(), polls=new Set();
  const questions=new Map(), replying=new Set();
  function attachPrompt(message,raw){
    const items=normalizeQuestions(raw,true);
    if(items)message.prompt={id:randomUUID(),questions:items,async:true};
  }
  let selected=null, parked=null, view=secret(), switching=false, reading=0;
  let defaults={source:'default',...modelSettings()}, loading=false, settings=null, routedTo=null;
  // Reading defaults is optional and must never delay pairing, open a thread
  // or overwrite the settings of an already opened conversation.
  async function refreshDefaults(){
    if(loading||!catalog?.defaults||closed)return;
    loading=true;
    let next;
    try{
      const result=await catalog.defaults();
      next={source:'default',...modelSettings(result.model,result.effort)};
    }catch{next={source:'unavailable',...modelSettings()};}
    loading=false;
    if(closed)return;
    defaults=next;
    if(!settings)changed();
  }
  function info(source,data){
    return {source,...modelSettings(data.model,data.effort)};
  }
  const images=new Map();
  let transfers=0;
  function registerImages(message){
    if(message.type!=='message'||message.final===false)return;
    const figures=[];
    const pattern=/!?\[([^\]\n]{0,200})\][ \t]*(?:\n[ \t]*)?\([ \t]{0,8}<?([^<>\r\n\[\]]{1,2048}?\.(?:png|jpe?g|webp|gif))>?(?:[ \t]+"[^"\n]{0,200}")?[ \t]*\)/gi;
    for(const [syntax,label,src] of message.text.matchAll(pattern)){
      if(/^(?:[a-z][\w+.-]*:|\/\/)/i.test(src)||figures.some(f=>f.syntax===syntax))continue;
      const key=secret();
      images.set(key,{src,cwd:selected?.thread.cwd||project});
      figures.push({key,syntax,label:label||src.split('/').at(-1)});
      if(images.size>512)images.delete(images.keys().next().value);
      if(figures.length===40)break;
    }
    if(figures.length)message.figures=figures;
  }
  // A local preview is display-only. It never enters the model context or history.
  if(preview){
    const sample={type:'message',id:'preview',text:preview,final:true,preview:true};
    registerImages(sample);messages.push(sample);
  }
  const library=()=>catalog??=makeBridge(()=>{});
  const failure=(err)=>err instanceof HistoryError ? err.message : '无法读取或继续对话，请刷新后重试。';
  function issue(){
    pairCode=String(randomInt(10000000,100000000)); tries=0;
    deadline=Date.now()+10*60*1000; lastUse=Date.now();
    return pairCode;
  }
  function respond(res,code,data){
    if(res.destroyed || res.writableEnded) return;
    res.writeHead(code,{...headers,'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify(data));
  }
  function changed(){
    rev++;
    for(const flush of [...polls]) flush();
  }
  function upsert(m){
    registerImages(m);
    const old=messages.findIndex(x=>x.id===m.id);
    if(old>=0) messages[old]=m;
    else messages.push(m);
    let remaining=350000;
    for(let i=messages.length-1;i>=0;i--){
      remaining-=(messages[i].text?.length||0)+(messages[i].command?.length||0)+(messages[i].output?.length||0);
      if(i<messages.length-120 || remaining<0){messages.splice(0,i+1);break;}
    }
  }
  function note(text){upsert({type:'notice',id:secret(),text:clean(text).slice(0,1600)});}
  function event(e){
    switch(e.type){
      case 'settings':settings=info('session',e);break;
      case 'rerouted':
        if(!busy)return;
        routedTo=modelSettings(e.model).model;
        break;
      case 'status': status=clean(e.text).slice(0,160);break;
      case 'message': {
        const text=clean(e.text);
        const item={type:'message',id:'a:'+e.id,text:text.length>100000?'…'+text.slice(-100000):text,final:!!e.final};
        if(e.final&&e.questions?.length)attachPrompt(item,e.questions);
        upsert(item);
        break;
      }
      case 'notice':note(e.text);break;
      case 'question':
        questions.set(e.id,{id:e.id,blocking:!!e.blocking,questions:e.questions});
        break;
      case 'command': upsert({type:'command',id:'c:'+e.id,command:clean(e.command).slice(0,4096),output:clean(e.output).slice(-12000),status:clean(e.status).slice(0,32)});break;
      case 'approval': pending.set(e.id,{id:e.id,description:String(e.description||''),command:String(e.command||'')});break;
      case 'resolved': pending.delete(e.id);questions.delete(e.id);break;
      case 'done':
        pending.clear();questions.clear();
        if(e.error)note(e.error);
        if(selected){
          status='正在同步对话';changed();
          finishSaved(e.turnId);
          return;
        }
        busy=false;status='';
        break;
      default: return;
    }
    changed();
  }
  async function finishSaved(turnId){
    const previous=selected, worker=bridge;
    // A stored thread must be re-validated and resumed from disk on every send.
    // Give the app-server time to flush the last turn before opening it elsewhere.
    let synced=false;
    try{
      for(const delay of [120,350,850]){
        if(!turnId || closed)break;
        await new Promise(ok=>setTimeout(ok,delay));
        if(closed || previous!==selected)return;
        const fresh=await library().read({id:previous.thread.id});
        if(fresh.latestTurnId===turnId && !fresh.active){
          previous.revision=fresh.revision;
          previous.thread=fresh.thread;
          synced=true;
          break;
        }
      }
    }catch{}
    finally{
      if(!closed && previous===selected){
        bridge=undefined;previous.stale=!synced;
        busy=false;status='';changed();
      }
      worker?.close();
    }
  }
  function switchTo(page){
    if(!selected)parked={bridge,messages,settings,routedTo};
    else {const old=bridge;bridge=undefined;old?.close();}
    if(page){
      selected={thread:page.thread,revision:page.revision,nextCursor:page.nextCursor,active:page.active};
      bridge=undefined;messages=page.messages;
      settings=info('history',page.thread);routedTo=null;
      // Only a question after the most recent user message can still need a
      // follow-up. A pending RPC in an external editor belongs to that editor.
      const latest=messages.findLastIndex(m=>m.type==='user');
      messages.forEach((m,index)=>{
        if(!page.active&&index>latest&&m.questions?.length)attachPrompt(m,m.questions);
        delete m.questions;
      });
    }else{
      selected=null;bridge=parked?.bridge;messages=parked?.messages||[];
      settings=parked?.settings??null;routedTo=parked?.routedTo??null;parked=null;
    }
    images.clear();messages.forEach(registerImages);
    status='';pending.clear();questions.clear();view=secret();changed();
  }
  function reset(){
    epoch++;const prior=bridge;bridge=undefined;prior?.close();
    parked?.bridge?.close();parked=selected=null;view=secret();images.clear();
    settings=null;routedTo=null;
    busy=false;messages=[];pending.clear();questions.clear();status='';requests.clear();changed();
  }
  function snapshot(){
    const current=selected?{...publicThread(selected.thread),active:selected.active,stale:!!selected.stale,locked:!!selected.locked,
      nextCursor:selected.nextCursor}:null;
    const modelInfo={...(settings||defaults),loading:!settings&&loading,routedTo};
    return {rev,busy,status,messages,modelInfo,approvals:[...pending.values()],questions:[...questions.values()],
      view,current,projectName:clean(basename(project)),hasTemporary:!!parked?.messages.length};
  }
  function wait(res, auth){
    function cleanup(){polls.delete(flush);clearTimeout(timer);}
    function flush(){
      cleanup();
      if(!same(auth,token))respond(res,401,{});
      else respond(res,200,snapshot());
    }
    const timer=setTimeout(()=>{
      cleanup();
      if(!same(auth,token))respond(res,401,{});
      else respond(res,200,{rev});
    },16000);
    polls.add(flush);res.once('close',cleanup);
  }
  async function handle(req,res){
    const send=(code,obj={})=>respond(res,code,obj);
    const host='127.0.0.1:'+server.address().port;
    if(closed || req.headers.host!==host) return send(403);
    // Only serve the explicitly registered UI files. A UI refresh must not
    // terminate in-memory chats when the browser files change.
    const asset=req.method==='GET' && assets.get(req.url.split('?',1)[0]);
    if(asset){
      const [type,file]=asset;
      const buf=await readFile(file);
      res.writeHead(200,{...headers,'Content-Type':type+'; charset=utf-8'});res.end(buf);return;
    }
    if(req.method!=='POST'||!req.url.startsWith('/api/'))return send(404);
    if(req.headers.origin!=='http://'+host || req.headers['content-type']!=='application/json')return send(403);
    let action=req.url.slice(5),followupId;
    const auth=req.headers['x-session'];
    if(action!=='pair' && !same(auth,token))return send(401);
    const len=Number(req.headers['content-length']);
    if(!Number.isSafeInteger(len)||len<2||len>65536||req.headers['transfer-encoding'])return send(413);
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    let b;
    try{b=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return send(400);}
    if(!b || typeof b!=='object')return send(400);
    if(action==='pair'){
      if(!pairCode || Date.now()>deadline || tries>=8)return send(410);
      tries++;
      if(!same(b.code,pairCode))return send(403);
      pairCode='';token=secret();lastUse=Date.now();refreshDefaults();changed();
      return send(200,{token});
    }
    if(!same(auth,token))return send(401);
    lastUse=Date.now();
    if(action==='poll'){
      if(b.rev!==rev)return send(200,snapshot());
      if(polls.size>=6)return send(429);
      wait(res,auth);return;
    }
    if(action==='logout'){token='';changed();return send(200);}
    if(!history&&['threads','earlier','open','fork'].includes(action))
      return send(422,{message:'历史功能未启用。请在服务器运行 ~/codex-web doctor 查看原因。'});
    if(action==='image'){
      // Accept only an opaque reference from a reply in this conversation.
      // The browser can never supply a filesystem path.
      if(b.view!==view)return send(409);
      const ref=images.get(b.key);
      if(!ref)return send(404);
      if(transfers>=6)return send(429);
      transfers++;
      try{
        const file=await readProjectImage(ref.src,ref.cwd,project);
        if(!same(auth,token))return send(401);
        if(b.view!==view || !file)return send(404);
        res.writeHead(200,{...headers,'Content-Type':file.type,'Content-Length':file.data.length});
        res.end(file.data);return;
      }finally{transfers--;}
    }
    if(action==='threads' || action==='earlier'){
      if(reading>=3)return send(429);
      const currentView=view;
      reading++;
      try{
        let result;
        if(action==='threads'){
          result=await library().list({query:b.query,cursor:b.cursor});
          result={...result,threads:result.threads.map(publicThread)};
        }else{
          if(!selected || b.view!==view || !b.cursor)return send(409);
          const page=await library().read({id:selected.thread.id,cursor:b.cursor});
          if(view!==currentView)return send(409);
          if(!same(auth,token))return send(401);
          page.messages.forEach(registerImages);
          result={messages:page.messages,nextCursor:page.nextCursor};
        }
        if(!same(auth,token))return send(401);
        return send(200,result);
      }catch(err){return send(422,{message:failure(err)});}
      finally{reading--;}
    }
    if((selected || b.view!==undefined) && b.view!==view)return send(409);
    if(switching)return send(409);
    if(action==='open'){
      if(busy || b.view!==view)return send(409);
      if(b.id===null){
        if(selected)switchTo(null);
        return send(200,snapshot());
      }
      switching=true;
      try{
        const page=await library().read({id:b.id});
        if(!same(auth,token))return send(401);
        switchTo(page);
        return send(200,snapshot());
      }catch(err){return send(422,{message:failure(err)});}
      finally{switching=false;}
    }
    if(action==='fork'){
      if(busy || !selected?.locked || b.view!==view || b.confirm!==true)return send(409);
      switching=true;
      const worker=makeBridge(()=>{});
      try{
        const id=await worker.fork(selected.thread.id,selected.revision);
        worker.close();
        let page;
        for(const delay of [180,450,950]){
          await new Promise(ok=>setTimeout(ok,delay));
          if(!same(auth,token))return send(401);
          try{page=await library().read({id});break;}catch{}
        }
        if(!page)return send(422,{message:'已创建分支，请稍后从历史列表打开。'});
        if(!same(auth,token))return send(401);
        switchTo(page);return send(200,snapshot());
      }catch(err){return send(422,{message:failure(err)});}
      finally{worker.close();switching=false;}
    }
    if(action==='new'){
      if(busy)return send(409);
      reset();refreshDefaults();return send(200);
    }
    if(action==='reply'){
      if(b.view!==view||typeof b.id!=='string'||replying.has(b.id))return send(409);
      const source=messages.find(m=>m.prompt?.id===b.id);
      const form=source?.prompt||questions.get(b.id);
      if(!form||(!source&&!busy))return send(409);
      const answer=parseReply(form.questions,b.answers);
      if(!answer)return send(400);
      const text=formatReply(form.questions,answer.values);
      if(!source||busy){
        const worker=bridge,activeView=view;
        if(!worker||(source&&b.followup===true))return send(409);
        replying.add(form.id);
        try{
          if(source)await worker.steer(text);
          else await worker.reply(form.id,answer.native);
          if(activeView!==view)return send(409);
          if(source)delete source.prompt;
          else{
            questions.delete(form.id);
            upsert({type:'message',id:'ask:'+form.id,final:true,text:form.questions.map(q=>q.question).join('\n')});
          }
          upsert({type:'user',id:'reply:'+form.id,text:answer.values.join('\n')});
          changed();return send(200);
        }catch{return send(409);}
        finally{replying.delete(form.id);}
      }
      // An async prompt may outlive its turn. Only an explicit follow-up can
      // start another one, through the normal history and revision checks.
      if(b.followup!==true)return send(409);
      followupId=form.id;
      b={view,id:'reply-'+form.id,text};
      action='send';
    }
    if(action==='send'){
      if(typeof b.text!=='string'||!b.text.trim()||b.text.length>12000||typeof b.id!=='string'||!/^[a-zA-Z0-9-]{8,80}$/.test(b.id))return send(400);
      if(requests.has(b.id))return send(200);
      if(busy)return send(409);
      if(selected){
        if(selected.active||selected.stale)return send(409);
        switching=true;
        const worker=makeBridge(e=>{if(bridge===worker)event(e);});
        try{
          const resumed=await worker.resume(selected.thread.id,selected.revision);
          if(!same(auth,token)){worker.close();return send(401);}
          bridge=worker;
          if(resumed)settings=info('session',resumed);
        }catch(err){
          worker.close();
          if(!selected || closed || !same(auth,token))return send(401);
          selected.stale=true;selected.locked=err instanceof HistoryError && err.code==='locked';changed();
          return send(422,{message:failure(err)});
        }finally{switching=false;}
      }
      if(!bridge){
        const current=++epoch;
        bridge=makeBridge(e=>{if(current===epoch && !selected)event(e);});
      }
      requests.add(b.id);if(requests.size>500) requests.delete(requests.values().next().value);
      routedTo=null;
      for(const m of messages)if(!followupId||m.prompt?.id===followupId)delete m.prompt;
      busy=true;status='正在处理';upsert({type:'user',id:'u:'+b.id,text:b.text.trim()});changed();
      const sender=bridge;
      Promise.resolve().then(()=>sender.send(b.text.trim())).catch(()=>{
        if(sender===bridge && busy)event({type:'done',error:'未能发送给 Codex，请检查连接。'});
      });
      return send(200);
    }
    if(action==='stop'){
      if(busy)await bridge.interrupt();
      return send(200);
    }
    if(action==='answer'){
      const item=pending.get(b.id);
      if(!item||item.sending||typeof b.allow!=='boolean')return send(409);
      // Never approve a command that cannot be shown faithfully.
      if(b.allow && (clean(item.command)!==item.command||clean(item.description)!==item.description))return send(400);
      item.sending=true;
      try{await bridge.answer(b.id,b.allow);pending.delete(b.id);changed();}
      finally{item.sending=false;}
      return send(200);
    }
    send(404);
  }
  const server=createServer({maxHeaderSize:8192,requestTimeout:12000,headersTimeout:7000},(req,res)=>{
    handle(req,res).catch(()=>respond(res,500,{}));
  });
  server.maxConnections=40;
  server.setTimeout(30000);
  return {
    server, issue,
    start:()=>new Promise((ok,fail)=>{
      server.once('error',fail);
      server.listen(port,'127.0.0.1',()=>{server.off('error',fail);ok(server.address().port);});
    }),
    expired:()=>!busy && Date.now()-lastUse>8*3600*1000,
    close(){closed=true;token='';pairCode='';catalog?.close();reset();server.close();server.closeAllConnections();}
  };
}
