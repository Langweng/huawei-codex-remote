// Integration check against an installed app-server, with an empty profile,
// dummy model over loopback, no API key, and no real user prompts.
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {CodexBridge} from './adapter.mjs';
import {createService} from './server.mjs';

const bin=process.argv[2];
if(!bin)throw Error('Pass the path to the installed Codex binary');
// Supply an installed model ID with async-question support to exercise both
// transports. Only the local stub below receives the artificial prompts.
const asyncModel=process.argv[3];
if(asyncModel&&!/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(asyncModel))throw Error('Invalid model ID');
for(const mode of (asyncModel?['request','steer','next']:['request'])){
  const cwd=mkdtempSync('/tmp/test-phone-questions-');
  const home=cwd+'/.codex';
  mkdirSync(home,{mode:0o700});
  const model=mode==='request'?'gpt-5.4':asyncModel;
  const tool=mode==='request'?'request_user_input':'request_user_input_async';
  const questions=mode==='request'
    ?[{id:'metric',header:'选择',question:'查看哪项？',options:[{label:'EPE',description:'误差'},{label:'Loss',description:'训练损失'}]}]
    :[{title:'查看哪项？',options:['EPE','Loss']}];
  const fakeRequests=[];
  const gate=Promise.withResolvers();
  const provider=createServer(async(req,res)=>{
    if(!req.url.includes('responses'))return res.writeHead(404).end();
    const chunks=[];for await(const b of req)chunks.push(b);
    const payload=JSON.parse(Buffer.concat(chunks));
    const n=fakeRequests.push(payload);
    if(n===2&&mode==='steer')await gate.promise;
    if(n>5)return res.writeHead(400).end();
    res.writeHead(200,{'content-type':'text/event-stream'});
    const event=(type,params)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...params})+'\n\n');
    const meta={id:'resp-'+n,object:'response',created_at:1789000000,model};
    event('response.created',{response:{...meta,status:'in_progress'}});
    const namespace=payload.tools?.find(t=>t.tools?.some(inner=>inner.name===tool))?.name;
    const item=n===1
      ?{type:'function_call',id:'fc_1',call_id:'call_test',name:tool,namespace,arguments:JSON.stringify({questions})}
      :{type:'message',id:'msg_'+n,role:'assistant',content:[{type:'output_text',text:'模拟回答完成'}],phase:'final_answer'};
    event('response.output_item.added',{output_index:0,item:{...item,...(n===1?{arguments:''}:{content:[]})}});
    event('response.output_item.done',{output_index:0,item});
    event('response.completed',{response:{...meta,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:6,total_tokens:16}}});
    res.end();
  });
  await new Promise(ok=>provider.listen(0,'127.0.0.1',ok));
  const config='model_provider = "stub"\nmodel = "'+model+'"\n[model_providers.stub]\nname = "test-only"\nbase_url = "http://127.0.0.1:'+provider.address().port+'/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n';
  const effort=mode==='request'?null:mode==='steer'?'high':'ultra';
  const override=effort?'model_reasoning_effort = "'+effort+'"\n':'';
  writeFileSync(home+'/config.toml',override+config,{mode:0o600});
  const env={PATH:process.env.PATH,HOME:cwd,CODEX_HOME:home,LANG:'C.UTF-8',SHELL:'/bin/bash'};
  const make=emit=>new CodexBridge({bin,cwd,env,emit});
  const web=createService(make,0,{project:cwd,catalog:make(()=>{})});
  try{
    const origin='http://127.0.0.1:'+await web.start();
    let token='';
    async function post(action,body={},status=200){
      const r=await fetch(origin+'/api/'+action,{
        method:'POST',body:JSON.stringify(body),signal:AbortSignal.timeout(18000),
        headers:{origin,'content-type':'application/json','x-session':token}
      });
      assert.equal(r.status,status,mode+' '+action+' '+r.status);
      return r.json();
    }
    async function waitFor(name,check){
      for(let i=0;i<125;i++){
        const data=await post('poll');
        if(check(data))return data;
        await pause(80);
      }
      throw Error(mode+' missing '+name+' (model calls '+fakeRequests.length+')');
    }
    ({token}=await post('pair',{code:web.issue()}));
    const {view,modelInfo}=await waitFor('model defaults',s=>!s.modelInfo.loading);
    assert.deepEqual(modelInfo,{source:'default',model,effort,loading:false,routedTo:null});
    assert.equal(fakeRequests.length,0);
    await post('send',{view,id:'fake-0001',text:'询问选择'});
    const data=await waitFor('question',s=>mode==='request'?s.questions?.length:
      s.messages.some(m=>m.prompt)&& (mode==='next'?!s.busy:s.busy&&fakeRequests.length>1));
    const prompt=data.questions[0]||data.messages.find(m=>m.prompt).prompt;
    assert.deepEqual(data.modelInfo,{...modelInfo,source:'session'});
    assert.equal(fakeRequests[0].model,data.modelInfo.model);
    // A preset such as ultra need not use the same wire effort on each call.
    // The UI must show the session setting even then.
    if(effort==='high')assert.equal(fakeRequests[0].reasoning.effort,effort);
    if(effort==='ultra')assert.equal(data.modelInfo.effort,'ultra');
    assert.equal(prompt.questions[0].options[1].label,'Loss');
    const body={view,id:prompt.id,answers:[mode==='next'?{text:'自定义指标'}:{choice:1}],followup:mode==='next'};
    await post('reply',body);
    gate.resolve();
    await post('reply',body,409);
    const end=await waitFor('turn completion',s=>!s.busy&&fakeRequests.length>=2);
    assert.equal(end.questions.length,0);
    assert.equal(end.messages.filter(m=>m.prompt).length,0);
    const inputs=fakeRequests.slice(1).flatMap(p=>p.input);
    if(mode==='request'){
      const reply=inputs.find(i=>i.type==='function_call_output'&&i.call_id==='call_test');
      assert.equal(JSON.parse(reply.output).answers.metric.answers[0],'Loss');
    }else{
      const needle=mode==='next'?'自定义指标':'Loss';
      assert.ok(inputs.some(i=>i.role==='user'&&JSON.stringify(i.content).includes(needle)),'async reply missing from model input');
    }
    console.log('PASS installed Codex',mode,'model and effort, prompt, reply and duplicate protection');
  }finally{
    gate.resolve();web.close();provider.close();provider.closeAllConnections();
    await pause(180);rmSync(cwd,{recursive:true,force:true});
  }
}
