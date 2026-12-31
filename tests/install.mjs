// Integration test with a temporary user, real CLI, local random port and no real account.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, statSync, existsSync, readFileSync, writeFileSync, rmSync, unlinkSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

const cli=process.argv[2];
if(!cli||!isAbsolute(cli))throw Error('Pass the absolute path to a local Codex executable');
const repo=fileURLToPath(new URL('../',import.meta.url));
const home=mkdtempSync('/tmp/phone-home-');
const project=join(home,'中文 project'),app=join(home,'.local/share/huawei-codex-remote');
const env={HOME:home,PATH:process.env.PATH,LANG:'C.UTF-8',SHELL:'/bin/bash'};
const web=join(home,'codex-web');
mkdirSync(project);mkdirSync(join(home,'.codex'));
const socket=createServer();
socket.listen(0,'127.0.0.1');await once(socket,'listening');
const port=socket.address().port;
socket.close();await once(socket,'close');
const origin='http://127.0.0.1:'+port;
const run=(exe,args,ok=true)=>{
  const result=spawnSync(exe,args,{cwd:repo,env,encoding:'utf8',timeout:25000});
  assert.equal(result.status===0,ok,exe+' '+args.join(' ')+' failed: '+result.stderr);
  return result.stdout;
};
const install=(args,ok=true)=>run('bash',['install.sh',...args],ok);
const opts=['--project',project,'--port',String(port),'--codex',cli,'--no-history'];
let started=false;
try{
  writeFileSync(join(home,'.codex/config.toml'),
    'model_provider = "offline"\nmodel = "fixture-model"\n[model_providers.offline]\nname = "No network"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n');
  writeFileSync(web,'foreign file');
  install(opts,false);assert.equal(readFileSync(web,'utf8'),'foreign file');
  unlinkSync(web);
  install([...opts,'--port','0'],false);
  const ready=run('bash',['scripts/agent-setup.sh',...opts]);started=true;
  assert.match(ready,/本机网页校验通过/);
  assert.doesNotMatch(ready,/一次性配对码\s+\d{8}/);
  assert.equal(statSync(app).mode&0o777,0o700);
  assert.equal(statSync(join(app,'config.json')).mode&0o777,0o600);
  assert.ok(run(web,['doctor']).includes(String(port)));
  assert.match(run(web,['status']),/运行中/);
  const start=run(web,['start']);
  assert.doesNotMatch(start,/\d{8}/);
  assert.match(run(web,['status']),/运行中/);
  install(['--update'],false);
  install(['--uninstall'],false);
  assert.match(await (await fetch(origin+'/')).text(),/id="modelInfo"/);
  const code=run(web,[]).match(/一次性配对码\s+(\d{8})/)?.[1];
  assert.ok(code);
  let token='';
  const post=async(action,data={},status=200)=>{
    const result=await fetch(origin+'/api/'+action,{method:'POST',headers:{origin,'x-session':token,
      'content-type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(5000)});
    assert.equal(result.status,status);return result.json();
  };
  await post('poll',{},401);
  ({token}=await post('pair',{code}));
  await post('pair',{code},410);
  await post('threads',{},422);await post('open',{},422);
  let data=await post('poll');
  for(let n=0;data.modelInfo.loading&&n<80;n++){await delay(100);data=await post('poll');}
  assert.equal(data.projectName,'中文 project');
  assert.equal(data.modelInfo.model,'fixture-model');
  run(web,['stop']);started=false;
  await delay(350);
  assert.match(run(web,['status']),/未运行/);
  install(['--update','--history']);
  assert.equal(JSON.parse(readFileSync(join(app,'config.json'))).history,true);
  install(['--uninstall']);
  assert.ok(!existsSync(app)&&!existsSync(web)&&!existsSync(join(home,'codex-mobile')));
  assert.ok(existsSync(project)&&existsSync(join(home,'.codex/config.toml')));
  console.log('PASS temporary HOME, conflicts, real CLI, pairing, isolated history, update and uninstall');
}finally{
  if(started)run(web,['stop']);
  rmSync(home,{recursive:true,force:true});
}
