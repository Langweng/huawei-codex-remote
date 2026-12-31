'use strict';
const $=id=>document.getElementById(id);
const box=$('text'), area=$('scroll'), list=$('messages');
let auth='', generation=0, busy=false, connected=false, sending=false, draftId='', lastDraft='';
let approvals='', poller, lastRevision=-1;
let view='', current=null, cursor=null, switching=false, hasTemporary=false;
let pageSeq=0, moreCursor=null, searchTerm='', reading=false, older=[], paging=false;
const drawer=$('drawer');
const sourceName=s=>({cli:'终端',vscode:'VS Code',appServer:'Codex'})[s]||'Codex';
const projectLabel=name=>String(name||'').split(/[\\/]/).filter(Boolean).at(-1)||'';
const readonly=()=>current?.active||current?.stale;
const rows=new Map();
const cards=new Map(),questionList=$('questions');
function node(tag,cls,text){
  const el=document.createElement(tag);
  if(cls)el.className=cls;
  if(text!==undefined)el.textContent=text;
  return el;
}
function setAuth(value){
  auth=value;
  try{if(value)sessionStorage.setItem('pair',value);else sessionStorage.removeItem('pair');}catch{}
}
async function api(action,body={},signal){
  let r;
  try{
    r=await fetch('/api/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-Session':auth},
      cache:'no-store',credentials:'omit',body:JSON.stringify(body),signal:signal||AbortSignal.timeout?.(20000)});
  }catch{throw Error('连接中断，请检查 SSH 端口转发和网页服务。');}
  if(!r.ok){
    const message=({400:'内容有误，请检查后再试。',401:'配对已失效，请在终端重新运行 ~/codex-web。',403:'配对码有误，请核对后再试。',409:'会话已更新，请稍后重试。',410:'请在终端重新运行 ~/codex-web 获取新配对码。',413:'消息过长，请拆分发送。'})[r.status];
    const detail=r.status===422 ? await r.json().catch(()=>({})) : {};
    const err=Error(detail.message||message||'请求失败，请稍后重试。');err.status=r.status;throw err;
  }
  try{return action==='image'?await r.blob():await r.json();}
  catch{throw Error('响应中断，请检查 SSH 端口转发。');}
}
function connectedToServer(ok){
  connected=ok;
  $('state').textContent=ok?'已连接':'正在重连';
  $('state').classList.toggle('off',!ok);
  $('recovery').hidden=ok||!auth;
  buttons();
}
function buttons(){
  const promptOnly=busy&&cards.size>0&&!box.value;
  $('questionJump').hidden=!promptOnly;box.hidden=!!promptOnly;
  for(const card of cards.values())card.refresh();
  $('send').hidden=busy;$('stop').hidden=!busy;
  $('send').disabled=sending||switching||!connected||!box.value.trim()||!!readonly();
  $('new').disabled=busy||sending||switching||!connected;
  $('history').disabled=$('new').disabled;
  $('fork').disabled=$('refresh').disabled=$('new').disabled;
  $('earlier').disabled=paging||switching||!connected;
  $('stop').disabled=!connected;
}
function start(token,msg=''){
  showModel(null);
  cards.clear();questionList.replaceChildren();
  closeViewer();
  generation++;poller?.abort();setAuth(token);
  if(drawer.open)drawer.close();
  view='';current=null;cursor=null;older=[];switching=false;hasTemporary=false;
  $('threadInfo').hidden=$('readOnly').hidden=$('earlier').hidden=true;
  $('title').textContent='Codex';$('projectName').textContent='当前项目';
  $('workspace').textContent=$('workspace').title='';
  busy=false;sending=false;lastRevision=-1;connectedToServer(false);
  $('recovery').hidden=true;
  $('login').hidden=!!auth;$('chat').hidden=!auth;
  $('error').textContent=msg;$('code').value='';
  $('alert').textContent='';$('progress').hidden=true;
  rows.clear();list.replaceChildren();$('actions').replaceChildren();approvals='';
  box.value='';draftId='';lastDraft='';$('empty').hidden=true;
  if(auth)listen(generation);
}
const viewer=$('viewer'), canvas=$('canvas'), mainImage=canvas.querySelector('img');
function closeViewer(){
  if(viewer.open)viewer.close();
  mainImage.removeAttribute('src');
  mainImage.alt=$('plotTitle').textContent='';
}
viewer.oncancel=e=>{e.preventDefault();closeViewer();};
$('closeImage').onclick=closeViewer;
function zoomPlot(zoom,x=.5,y=.5){
  canvas.classList.toggle('zoomed',zoom);
  $('zoomImage').textContent=zoom?'适应屏幕':'放大';
  $('zoomImage').setAttribute('aria-pressed',String(zoom));
  canvas.scrollLeft=x*canvas.scrollWidth-canvas.clientWidth/2;
  canvas.scrollTop=y*canvas.scrollHeight-canvas.clientHeight/2;
}
$('zoomImage').onclick=()=>zoomPlot(!canvas.classList.contains('zoomed'));
mainImage.onclick=e=>{
  const r=mainImage.getBoundingClientRect();
  zoomPlot(!canvas.classList.contains('zoomed'),(e.clientX-r.left)/r.width,(e.clientY-r.top)/r.height);
};
// Fetch only visible plots. Blob URLs keep credentials and filesystem paths
// out of the browser's image requests, and are released on navigation.
const plots=new Map(), queue=[];
let loading=0;
const near='IntersectionObserver' in window ? new IntersectionObserver(entries=>{
  for(const entry of entries)if(entry.isIntersecting){
    near.unobserve(entry.target);queue.push(entry.target);
  }
  drain();
},{root:area,rootMargin:'400px 0px'}):null;
function drain(){
  while(queue.length&&loading<3){
    const btn=queue.shift(), record=plots.get(btn);
    if(!record||!btn.isConnected||record.loading||record.url)continue;
    loading++;record.loading=true;
    loadPlot(btn,record).finally(()=>{loading--;record.loading=false;drain();});
  }
}
new MutationObserver(()=>{
  for(const [btn,record] of plots){
    if(btn.isConnected)continue;
    near?.unobserve(btn);
    if(record.url)URL.revokeObjectURL(record.url);
    plots.delete(btn);
  }
}).observe(list,{childList:true,subtree:true});
async function loadPlot(btn,record){
  const {figure,caption}=record;
  btn.disabled=true;caption.textContent=figure.label+' · 加载中…';
  const selected=view,gen=generation;
  const active=()=>gen===generation && selected===view && btn.isConnected;
  let url;
  try{
    const file=await api('image',{view:selected,key:figure.key});
    if(!active())return;
    const img=new Image();
    img.alt=figure.label;img.src=url=URL.createObjectURL(file);
    await img.decode();
    if(!active())return;
    const height=area.scrollHeight;
    const bottom=height-area.scrollTop-area.clientHeight<70;
    const above=btn.getBoundingClientRect().bottom<=area.getBoundingClientRect().top;
    record.url=url;
    btn.prepend(img);btn.disabled=false;
    caption.textContent=figure.label+' · 点击放大';
    if(bottom&&!onlyPreview())area.scrollTop=area.scrollHeight;
    else if(above)area.scrollTop+=area.scrollHeight-height;
  }catch(e){
    if(!active())return;
    if(e.status===401)return start('',e.message);
    caption.textContent=figure.label+(e.status===404?' · 项目图片不存在或不支持':' · 图片加载失败')+'，点击重试';
    btn.disabled=false;
  }finally{if(url&&!record.url)URL.revokeObjectURL(url);}
}
function makeFigure(figure){
  const btn=node('button','plot'),caption=node('span',null,figure.label);
  btn.type='button';btn.disabled=true;btn.append(caption);
  const record={figure,caption};plots.set(btn,record);
  btn.onclick=()=>{
    if(!record.url){queue.push(btn);drain();return;}
    mainImage.alt=$('plotTitle').textContent=figure.label;
    mainImage.src=record.url;viewer.showModal();zoomPlot(false);
  };
  if(near)near.observe(btn);
  else queueMicrotask(()=>{queue.push(btn);drain();});
  return btn;
}
function format(target,m){
  try{renderReply(target,m.text,m.figures,makeFigure);}
  catch{target.textContent=m.text;}
  if(m.preview)target.prepend(node('div','preview-label','截图数据预览 · 仅供查看，不会发送给模型'));
}
function onlyPreview(){return rows.size===1&&rows.has('preview');}
$('questionJump').onclick=()=>questionList.firstElementChild?.scrollIntoView({block:'start'});
function makeQuestionCard(prompt){
  const form=node('form','question-card'),top=node('div','question-top');
  const count=node('span','question-count'),hint=node('span','question-hint');
  const submit=node('button','primary question-submit','提交回答');
  const warning=node('div','question-error');
  warning.setAttribute('role','alert');
  form.autocomplete='off';submit.type='submit';
  top.append(node('span',null,'Codex 提问'),count);
  form.append(top);
  const values=prompt.questions.map(()=>null);
  const originalView=view;
  let submitting=false;
  function refresh(){
    const total=values.length,n=values.filter(Boolean).length;
    count.textContent='已回答 '+n+' / '+total;
    const followup=prompt.async&&!busy;
    hint.textContent=followup?'将作为下一条消息发送':prompt.async?'将补充到当前任务':'提交后继续';
    submit.textContent=submitting?'提交中…':followup?'发送回答':'提交回答';
    submit.disabled=submitting||n<total||!connected||switching||sending||!!readonly();
  }
  for(const [i,q] of prompt.questions.entries()){
    const field=node('fieldset','question-part');
    const title=(values.length>1?(i+1)+'. ':'')+q.question;
    field.append(node('legend',null,title));
    const input=node('textarea');
    input.rows=1;input.maxLength=4000;
    input.placeholder=q.options?.length?'或自己填写回答…':'填写回答…';
    input.setAttribute('aria-label',q.question+' · 自己填写');
    const options=[];
    function select(index){
      values[i]=index==null?(input.value.trim()?{text:input.value.trim()}:null):{choice:index};
      options.forEach((el,j)=>el.setAttribute('aria-pressed',String(index===j)));
      warning.textContent='';refresh();
    }
    for(const [j,o] of (q.options||[]).entries()){
      const option=node('button','question-option'),copy=node('span');
      option.type='button';option.setAttribute('aria-pressed','false');
      copy.append(node('strong',null,o.label));
      if(o.description)copy.append(node('small',null,o.description));
      option.append(copy);field.append(option);options.push(option);
      option.onclick=()=>{
        input.value='';
        select(values[i]?.choice===j?null:j);
      };
    }
    input.oninput=()=>select(null);
    field.append(input);form.append(field);
  }
  const bottom=node('div','question-bottom');
  bottom.append(hint,submit);form.append(warning,bottom);
  form.onsubmit=async e=>{
    e.preventDefault();
    if(submit.disabled||view!==originalView||!form.isConnected)return;
    const gen=generation;
    submitting=true;refresh();
    for(const field of form.querySelectorAll('fieldset'))field.disabled=true;
    try{
      await api('reply',{id:prompt.id,view:originalView,answers:values,followup:!!prompt.async&&!busy});
      if(gen===generation)wakePoll();
    }catch(err){
      if(gen!==generation||!form.isConnected)return;
      if(err.status===401)return start('',err.message);
      warning.textContent=err.status===409?'问题状态已变化，请核对后再提交。':
        err.status?err.message:'提交结果待确认，恢复连接后请先核对。';
      submitting=false;
      for(const field of form.querySelectorAll('fieldset'))field.disabled=false;
      refresh();wakePoll();
    }
  };
  return {form,refresh};
}
function showQuestions(data){
  const pending=[...(data.questions||[])];
  if(!readonly())for(const m of data.messages)if(m.prompt)pending.push(m.prompt);
  const active=new Set(pending.map(p=>p.id));
  for(const [id,card] of cards)if(!active.has(id)){card.form.remove();cards.delete(id);}
  let first;
  for(const prompt of pending){
    if(cards.has(prompt.id))continue;
    const card=makeQuestionCard(prompt);
    cards.set(prompt.id,card);questionList.append(card.form);
    first??=card.form;
  }
  return first;
}
const unconfirmed='发送结果待确认。恢复连接后请先核对消息，页面不会自动重发。';
function confirmSent(id){
  if(!id||draftId!==id)return;
  if(box.value===lastDraft)box.value='';
  draftId='';lastDraft='';
  if($('alert').textContent===unconfirmed)$('alert').textContent='';
}
const effortNames=new Map([
  ['none','关闭'],['minimal','最低'],['low','低'],['medium','中'],['high','高'],['xhigh','很高'],
  ['max','最高'],['ultra','极高'],['persistent','持续'],
]);
function effortLabel(value,missing){
  if(!value)return missing;
  const label=effortNames.get(value);
  return label?label+' · '+value:value;
}
function expandModel(open){
  $('modelLine').setAttribute('aria-expanded',String(open));
  $('modelNote').hidden=!open;
}
$('modelLine').onclick=()=>expandModel($('modelNote').hidden);
function showModel(info){
  // The previous backend serves pages from disk until the owner restarts it.
  $('modelInfo').hidden=!info;
  if(!info){
    expandModel(false);
    for(const id of ['modelName','modelEffort','modelRoute','modelNote'])$(id).textContent='';
    return;
  }
  const history=info.source==='history';
  const missing=info.loading?'读取中…':info.source==='unavailable'?'暂不可用':history?'未记录':'未指定';
  $('modelSource').textContent=history?'历史模型':info.source==='session'?'对话模型':'默认模型';
  $('modelName').textContent=info.loading?missing:info.model||missing;
  $('modelEffort').textContent=info.loading?missing:effortLabel(info.effort,
    info.source==='session'?'模型默认':missing);
  $('modelRoute').hidden=!info.routedTo;
  $('modelRoute').textContent=info.routedTo?(busy?'本轮已切换至 ':'上一轮已切换至 ')+info.routedTo:'';
  const source=history?'这里显示对话最近记录的设置，早期消息可能使用过其他模型或档位。':
    info.source==='session'?'这里显示 Codex 为当前对话返回的设置。':
    '这里显示当前项目的默认设置，开始对话后会更新。';
  const note=source+'推理强度是配置档位，单次请求的实际计算量会随任务变化。';
  if($('modelNote').textContent!==note)$('modelNote').textContent=note;
}
function render(data){
  if(lastRevision>=data.rev)return;
  // A poll can acknowledge a send even if the HTTP response was lost.
  if(draftId&&data.messages.some(m=>m.id==='u:'+draftId))confirmSent(draftId);
  const moved=view!==data.view;
  if(moved){
    closeViewer();
    expandModel(false);
    cards.clear();questionList.replaceChildren();
    older=[];cursor=data.current?.nextCursor;
    rows.clear();list.replaceChildren();view=data.view;
    if(current?.id!==data.current?.id){box.value='';draftId='';lastDraft='';}
  }
  const atBottom=area.scrollHeight-area.scrollTop-area.clientHeight<110 || moved;
  lastRevision=data.rev;busy=data.busy;
  showModel(data.modelInfo);
  current=data.current;hasTemporary=data.hasTemporary;
  $('threadInfo').hidden=!current;
  const project=projectLabel(data.projectName);
  $('projectName').textContent=project||'当前项目';
  $('title').textContent=current?.title||(project?'Codex · '+project:'Codex');
  $('workspace').textContent=current?[sourceName(current.source),current.cwd].filter(Boolean).join(' · '):'';
  $('workspace').title=current?.cwd||'';
  $('meta').textContent=current?'发送后将续写这条服务器对话':'临时对话 · 网页服务停止后清空';
  $('readOnly').hidden=!readonly();$('fork').hidden=!current?.locked;
  $('reason').textContent=current?.locked?'原客户端仍占用对话。请先在原端关闭后刷新，或新建分支。':
    current?.active?'原对话仍在运行，请在本轮结束后点上方「刷新」。':'请点上方「刷新」，核对最新消息后再发。';
  $('earlier').hidden=!cursor;
  const ids=new Set([...older,...data.messages].map(m=>m.id));
  for(const [id,row] of rows)if(!ids.has(id)){row.remove();rows.delete(id);}
  $('empty').hidden=ids.size!==0||!!current;
  for(const m of data.messages){
    let el=rows.get(m.id);
    if(!el){
      el=node(m.type==='command'?'details':'div',m.type);list.append(el);rows.set(m.id,el);
      if(m.type==='command')el.append(node('summary'),node('pre'));
    }
    el.hidden=!!m.prompt&&!readonly();
    const current=JSON.stringify(m);
    if(current===el.lastContent)continue;
    el.lastContent=current;
    if(m.type==='command'){
      const title=({inProgress:'执行中',completed:'已执行',failed:'执行失败',declined:'已拒绝'})[m.status]||'命令';
      el.firstChild.textContent=title+'  '+m.command;
      el.lastChild.textContent=m.command+(m.output?'\n\n'+m.output:'');
    }else if(m.type==='message')format(el,m);
    else el.textContent=m.text;
  }
  const pending=JSON.stringify(data.approvals);
  if(approvals!==pending){
    approvals=pending;$('actions').replaceChildren();
    for(const a of data.approvals){
      const el=node('div','approval');
      el.append(node('p',null,a.description),node('pre',null,a.command));
      for(const allow of [false,true]){
        const button=node('button',allow?'allow':'',allow?'仅允许这次':'拒绝');
        button.disabled=!!a.sending;
        button.onclick=async()=>{
          const controls=el.querySelectorAll('button');controls.forEach(b=>b.disabled=true);
          if(!await action('answer',{id:a.id,allow}))controls.forEach(b=>b.disabled=false);
        };
        el.append(button);
      }
      $('actions').append(el);
    }
  }
  const question=showQuestions(data);
  $('progress').hidden=!data.busy;
  $('activity').textContent=data.approvals.length?'等待你确认操作':data.questions?.length?'等待你回答':data.status||'正在处理';
  buttons();
  if(question&&atBottom)question.scrollIntoView({block:'start'});
  else if(atBottom&&!questionList.contains(document.activeElement))area.scrollTop=onlyPreview()?0:area.scrollHeight;
}
// Wake one existing poll or retry delay. Never replay a write on reconnect.
function wakePoll(){if(auth)poller?.abort();}
$('reconnect').onclick=wakePoll;
window.addEventListener('online',wakePoll);
window.addEventListener('pageshow',e=>{if(e.persisted)wakePoll();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)wakePoll();});
function pause(ms,signal){
  return new Promise(resolve=>{
    if(signal.aborted)return resolve();
    const timer=setTimeout(finish,ms);
    function finish(){
      clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();
    }
    signal.addEventListener('abort',finish,{once:true});
  });
}
async function listen(gen){
  let attempt=0, resync=true;
  while(gen===generation){
    const controller=poller=new AbortController();
    const {signal}=controller;
    // Normal long polls may wait 16 s. A forced snapshot returns immediately.
    let timedOut=false, data, failure;
    const timer=setTimeout(()=>{timedOut=true;controller.abort();},resync?12000:24000);
    try{
      data=await api('poll',{rev:resync?-1:lastRevision},signal);
    }catch(e){failure=e;}
    finally{clearTimeout(timer);}
    if(gen!==generation)return;
    if(failure?.status===401)return start('',failure.message);
    if(signal.aborted&&!timedOut){resync=true;continue;}
    if(failure||timedOut){
      resync=true;
      connectedToServer(false);
      if(timedOut)poller=new AbortController();
      await pause(Math.min(5000,600*++attempt),poller.signal);
      continue;
    }
    attempt=0;connectedToServer(true);
    try{render(data);}
    catch{$('alert').textContent='消息显示失败，请刷新网页。';}
    if(data.busy)await pause(110,signal);
    resync=signal.aborted;
  }
}
async function action(name,body){
  const gen=generation,originalView=view;
  $('alert').textContent='';
  try{await api(name,{...body,view});return gen===generation;}
  catch(e){
    if(gen!==generation||view!==originalView)return false;
    if(e.status===401)start('',e.message);
    else if(name==='send'&&body.id!==draftId)return false;
    else if(name==='send'&&(!e.status||e.status>=500)){
      $('alert').textContent=unconfirmed;
      connectedToServer(false);wakePoll();
    }
    else $('alert').textContent=e.message;
    return false;
  }
}
$('pair').onsubmit=async e=>{
  e.preventDefault();$('connect').disabled=true;$('error').textContent='';
  try{const r=await api('pair',{code:$('code').value.trim()});start(r.token);}
  catch(err){$('error').textContent=err.message;$('code').select();}
  finally{$('connect').disabled=false;}
};
$('code').oninput=e=>{e.target.value=e.target.value.replace(/[^0-9]/g,'');};
box.oninput=buttons;
$('composer').onsubmit=async e=>{
  e.preventDefault();
  if(busy||sending||switching||readonly()||!connected||!box.value.trim())return;
  const text=box.value;
  if(!draftId||lastDraft!==text){
    draftId=Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,'0')).join('');
    lastDraft=text;
  }
  const gen=generation,id=draftId;
  sending=true;buttons();
  const sent=await action('send',{text,id});
  if(gen!==generation)return;
  if(sent){
    confirmSent(id);
    area.scrollTop=area.scrollHeight;
  }
  sending=false;buttons();
};
box.onkeydown=e=>{
  if(!e.isComposing && e.key==='Enter' && (e.ctrlKey||e.metaKey)){e.preventDefault();$('composer').requestSubmit();}
};
$('stop').onclick=()=>action('stop');
$('new').onclick=async()=>{
  if(!current&&!rows.size){box.focus();return;}
  if((!current||hasTemporary)&&!confirm('清空上次的网页临时对话，重新开始？已保存的服务器对话不会删除。'))return;
  if(current&&box.value&&!confirm('放弃未发送的草稿？'))return;
  if(await action('new'))box.value='';
};
$('logout').onclick=async()=>{
  if(!confirm('退出后需要重新配对。服务器上的网页会话会继续运行。'))return;
  if(await action('logout'))start('','已退出配对。');
};
function historyError(e){
  if(e.status===401)return start('',e.message);
  $(drawer.open?'historyHint':'alert').textContent=e.message;
}
async function loadThreads(more=false){
  if(switching)return;
  const seq=++pageSeq;
  if(!more){
    $('threads').replaceChildren();moreCursor=null;searchTerm=$('query').value.trim();
  }
  $('historyHint').textContent='正在加载对话…';$('more').hidden=true;
  try{
    const result=await api('threads',{query:searchTerm,cursor:moreCursor});
    if(seq!==pageSeq||!drawer.open)return;
    for(const t of result.threads){
      const entry=node('button','entry'), info=node('small');
      entry.setAttribute('aria-current',String(t.id===current?.id));
      const d=new Date(t.updatedAt*1000);
      const time=d.toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
      info.append(node('span',null,[sourceName(t.source),t.cwd].filter(Boolean).join(' · ')),node('time',null,time));
      entry.append(node('strong',null,t.title),info);
      if(t.model||t.effort)entry.append(node('span','thread-model',
        (t.model||'模型未记录')+'  ·  推理强度 '+effortLabel(t.effort,'未记录')));
      entry.onclick=()=>openThread(t.id);
      $('threads').append(entry);
    }
    moreCursor=result.nextCursor;$('more').hidden=!moreCursor;
    $('historyHint').textContent=$('threads').childElementCount||moreCursor?'当前账号 · 最近更新':searchTerm?'没有匹配的标题':'当前账号在这台服务器上没有可见的对话。';
  }catch(e){if(seq===pageSeq)historyError(e);}
}
async function openThread(id,fork=false){
  if(switching||busy||sending)return;
  const same=id===(current?.id||null);
  if(!same&&box.value&&!confirm('切换对话会放弃未发送的草稿，继续吗？'))return;
  const gen=generation, draft=box.value;
  ++pageSeq;switching=true;buttons();$('alert').textContent='';
  $('historyHint').textContent='正在打开…';$('refresh').textContent='加载中';
  try{
    const data=await api(fork?'fork':'open',{id,view,confirm:fork});
    if(gen!==generation)return;
    if(drawer.open)drawer.close();
    render(data);
    if(fork)box.value=draft;
  }catch(e){if(gen===generation)historyError(e);}
  finally{switching=false;$('refresh').textContent='刷新';buttons();}
}
$('history').onclick=()=>{
  $('temporary').hidden=!current;$('query').value='';
  drawer.showModal();loadThreads();
};
$('dismiss').onclick=()=>drawer.close();
drawer.onclose=()=>{pageSeq++;$('threads').replaceChildren();$('query').value='';searchTerm='';moreCursor=null;};
$('finder').onsubmit=e=>{e.preventDefault();loadThreads();};
$('query').onsearch=()=>{if(!$('query').value&&searchTerm)loadThreads();};
$('more').onclick=()=>loadThreads(true);
$('temporary').onclick=()=>openThread(null);
$('refresh').onclick=()=>{if(current)openThread(current.id);};
$('fork').onclick=()=>{
  if(current?.locked&&confirm('将当前已保存的上下文复制到一个新的服务器对话。原对话不变，两个对话仍共享项目文件。继续吗？'))openThread(current.id,true);
};
$('earlier').onclick=async()=>{
  if(paging||!cursor)return;
  const before=view; paging=true;buttons();$('earlier').textContent='加载中…';
  try{
    const data=await api('earlier',{view,cursor});
    if(view!==before)return;
    const frag=document.createDocumentFragment(), height=area.scrollHeight;
    for(const m of data.messages){
      if(rows.has(m.id))continue;
      const el=node('div',m.type);
      if(m.type==='message')format(el,m);else el.textContent=m.text;
      rows.set(m.id,el);older.push(m);frag.append(el);
    }
    list.prepend(frag);cursor=data.nextCursor;$('earlier').hidden=!cursor;
    area.scrollTop+=area.scrollHeight-height;
  }catch(e){if(view===before)historyError(e);}
  finally{paging=false;$('earlier').textContent='加载更早的消息';buttons();}
};
const examples=[
  '请只读查看当前项目，简要介绍主要目录、入口文件和测试方法。',
  '请汇总服务器的 CPU、内存和磁盘使用情况。如果有 GPU，也列出各卡的利用率和显存占用。只读查看，不修改文件。',
  '请用交互式提问工具让我选择想了解「项目结构」还是「如何测试」，也允许自己填写。等我回答后再解释。',
];
document.querySelectorAll('#empty button').forEach((button,i)=>button.onclick=()=>{
  if(box.value&&!confirm('用示例替换未发送的文字？'))return;
  box.value=examples[i];buttons();box.focus();
});
let existing='';
try{existing=sessionStorage.getItem('pair')||'';}catch{}
start(existing);
