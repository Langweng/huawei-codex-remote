import assert from 'node:assert/strict';
import {request} from 'node:http';
import test from 'node:test';
import {createService} from './server.mjs';

const metric = {
  id:'metric', header:'标题', question:'问题', isOther:false, isSecret:false,
  options:[{label:'EPE',description:'误差'},{label:'Loss',description:'损失'}],
};
const detail = {
  id:'detail', header:'补充', question:'请给出说明', options:null, isOther:false, isSecret:false,
};
const answers = [{choice:0},{text:'中文说明'}];

async function setup(t) {
  const replies=[], approvals=[];
  const bridge = {
    send() {}, close() {},
    async reply(id, value) {
      replies.push({id, value});
      if (this.pending) await this.pending;
      this.emit({type:'resolved', id});
    },
    answer(id,allow) {
      approvals.push({id,allow});
      this.emit({type:'resolved',id});
    },
  };
  const service=createService(emit=>Object.assign(bridge,{emit}),0);
  const port=await service.start();
  t.after(()=>service.close());
  const host='127.0.0.1:'+port;
  let token='';
  async function post(name,data={},status=200,authenticated=true) {
    const body=Buffer.from(JSON.stringify(data));
    const response=await new Promise((resolve,reject)=>{
      const req=request({
        hostname:'127.0.0.1',port,method:'POST',path:'/api/'+name,
        headers:{host,origin:'http://'+host,'content-type':'application/json',
          'content-length':body.length,...(authenticated?{'x-session':token}:{})},
        agent:false,signal:AbortSignal.timeout(4000),
      },resolve);
      req.on('error',reject);
      req.end(body);
    });
    let text='';
    response.setEncoding('utf8');
    for await (const chunk of response) text+=chunk;
    assert.equal(response.statusCode,status,name+' returned HTTP '+response.statusCode);
    assert.equal(response.headers['cache-control'],'no-store');
    return JSON.parse(text);
  }
  ({token}=await post('pair',{code:service.issue()}));
  const {view}=await post('poll');
  assert.ok(view);
  await post('send',{view,id:'question-test-01',text:'选择测试'});
  const ask=(id='q1',questions=[metric,detail],blocking=true)=>
    bridge.emit({type:'question',id,blocking,questions});
  ask();
  return {bridge,post,ask,replies,approvals,view,reply:{view,id:'q1',answers}};
}

test('questions survive polling and map positional responses to native question IDs',async t=>{
  const {post,reply,replies,bridge}=await setup(t);
  const first=await post('poll');
  assert.equal(first.busy,true);
  assert.equal(first.questions.length,1);
  const [question]=first.questions;
  assert.equal(question.id,'q1');
  assert.equal(question.blocking,true);
  assert.deepEqual(question.questions,[metric,detail]);
  assert.deepEqual((await post('poll')).questions,first.questions);
  await post('reply',reply);
  assert.deepEqual(replies,[{id:'q1',value:{metric:{answers:['EPE']},detail:{answers:['中文说明']}}}]);
  const after=await post('poll');
  assert.deepEqual(after.questions,[]);
  assert.equal(after.busy,true);
  assert.ok(after.rev>first.rev);
  await post('reply',reply,409);
  assert.equal(replies.length,1);
  bridge.emit({type:'done'});
  assert.equal((await post('poll')).busy,false);
});

test('reply requires a session, current view and a pending question, separate from approvals',async t=>{
  const {post,reply,view,bridge,replies,approvals}=await setup(t);
  bridge.emit({type:'approval',id:'a1',description:'测试',command:'pwd'});
  await post('reply',reply,401,false);
  await post('reply',{id:'q1',answers},409);
  await post('reply',{...reply,view:'stale-view'},409);
  await post('reply',{...reply,id:'unknown'},409);
  await post('reply',{...reply,id:'a1'},409);
  await post('answer',{view,id:'q1',allow:true},409);
  assert.deepEqual(replies,[]);
  assert.deepEqual(approvals,[]);
  const before=await post('poll');
  assert.equal(before.questions[0].id,'q1');
  assert.equal(before.approvals[0].id,'a1');
  await post('answer',{view,id:'a1',allow:false});
  assert.deepEqual(approvals,[{id:'a1',allow:false}]);
  assert.equal((await post('poll')).questions[0].id,'q1');
  await post('reply',{...reply,answers:[{choice:1},answers[1]]});
  assert.deepEqual(replies[0].value.metric.answers,['Loss']);
});

test('rejects malformed, partial, out-of-range and empty answers without consuming the request',async t=>{
  const {post,reply,replies}=await setup(t);
  for (const invalid of [
    undefined,null,{},[],[answers[0]],[...answers,{text:'extra'}],
    [null,answers[1]],[{},answers[1]],
    ...[-1,2,0.5,'0',null,true].map(choice=>[{choice},answers[1]]),
    [answers[0],{choice:0}],[answers[0],{text:''}],[answers[0],{text:'  \n\t　'}],
  ]) await post('reply',{...reply,answers:invalid},400);
  assert.deepEqual(replies,[]);
  assert.equal((await post('poll')).questions[0].id,'q1');
  await post('reply',reply);
  assert.equal(replies.length,1);
});

test('a second submission is refused while the bridge is still processing the first',async t=>{
  const {post,reply,replies,bridge}=await setup(t);
  const gate=Promise.withResolvers();
  const entered=Promise.withResolvers();
  const original=bridge.reply.bind(bridge);
  bridge.pending=gate.promise;
  bridge.reply=(...args)=>{entered.resolve();return original(...args);};
  const first=post('reply',reply);
  try {
    await Promise.race([entered.promise,first]);
    await post('reply',reply,409);
    assert.equal(replies.length,1);
  } finally {
    gate.resolve();
    await first;
  }
  await post('reply',reply,409);
  assert.deepEqual((await post('poll')).questions,[]);
});

test('externally resolved and completed requests cannot be answered by an old page',async t=>{
  const {post,reply,bridge,replies,ask}=await setup(t);
  bridge.emit({type:'resolved',id:'q1'});
  assert.deepEqual((await post('poll')).questions,[]);
  await post('reply',reply,409);
  ask('q2');
  assert.equal((await post('poll')).questions[0].id,'q2');
  bridge.emit({type:'done'});
  const ended=await post('poll');
  assert.equal(ended.busy,false);
  assert.deepEqual(ended.questions,[]);
  await post('reply',{...reply,id:'q2'},409);
  assert.deepEqual(replies,[]);
});

test('async response after turn completion requires consent and preserves other pending questions',async t=>{
  const {post,bridge,view}=await setup(t);
  const sent=[];
  bridge.send=text=>sent.push(text);
  for(const title of ['训练？','验证？']){
    bridge.emit({type:'message',id:title,text:title,final:true,questions:[{title,options:['是','否']}]});
  }
  const [a,b]=(await post('poll')).messages.filter(m=>m.prompt).map(m=>m.prompt.id);
  assert.match('reply-'+a,/^[a-zA-Z0-9-]{8,80}$/);
  const body={id:a,view,answers:[{choice:1}]};
  bridge.emit({type:'done'});
  await post('reply',body,409);
  assert.deepEqual(sent,[]);
  await post('reply',{...body,followup:true});
  await post('reply',{...body,followup:true},409);
  assert.deepEqual(sent,['训练？\n否']);
  assert.deepEqual((await post('poll')).messages.filter(m=>m.prompt).map(m=>m.prompt.id),[b]);
});
