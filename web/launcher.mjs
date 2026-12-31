import { spawn, spawnSync } from 'node:child_process';
import { createServer, createConnection } from 'node:net';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { join,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, unlinkSync, lstatSync } from 'node:fs';
import {cliEnvironment,validate,detect,describe,onPath} from './runtime.mjs';
import { createService } from './server.mjs';
import { CodexBridge } from './adapter.mjs';

process.umask(0o077);
const entry=fileURLToPath(import.meta.url), dir=dirname(entry);
const socket=join(dir,createHash('sha256').update(hostname()).digest('hex').slice(0,12)+'.sock');
const action=process.argv[2]||'code';
let project,port,config,cliEnv;
async function serve(){
  const {bin,compatible,enableInput}=detect(config);
  // Optional one-time local Markdown preview. No public endpoint can set this.
  let preview='';
  if(process.argv[3]==='--preview'){
    process.stdin.setEncoding('utf8');
    for await(const chunk of process.stdin){preview+=chunk;if(preview.length>65536)throw Error('预览太长');}
  }
  const makeBridge=emit=>new CodexBridge({bin,cwd:project,env:cliEnv,emit,enableInput});
  const history=!!config.history&&compatible;
  const site=createService(makeBridge,port,{project,preview,catalog:makeBridge(()=>{}),history});
  await site.start();
  // Only the owner of this private directory can issue pairing codes.
  if(existsSync(socket)){
    if(!lstatSync(socket).isSocket())throw Error('控制文件异常。');
    unlinkSync(socket);
  }
  let timer,stopping=false;
  const control=createServer(conn=>{
    conn.setTimeout(2500,()=>conn.destroy());
    conn.once('data',buf=>{
      const op=buf.toString().trim();
      if(op==='stop'){conn.end('stopped',stop);return;}
      conn.end(op==='code'?site.issue():'running');
    });
    conn.on('error',()=>{});
  });
  function stop(){
    if(stopping)return;
    stopping=true;clearInterval(timer);site.close();control.close();
    setTimeout(()=>process.exit(0),3500).unref();
  }
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
  timer=setInterval(()=>{if(site.expired())stop();},60000);
  control.on('error',()=>{process.send?.('error');stop();});
  control.listen(socket,()=>{process.send?.('ready');process.disconnect?.();});
}
function control(op){
  return new Promise((ok,fail)=>{
    let text='';
    const c=createConnection(socket,()=>c.write(op+'\n'));
    c.setTimeout(3000,()=>c.destroy(new Error('控制连接超时')));
    c.on('data',b=>{text+=b;});
    c.on('error',err=>['ENOENT','ECONNREFUSED'].includes(err.code)?ok(null):fail(err));
    c.on('end',()=>ok(text));
  });
}
function start(withPreview=false){
  return new Promise((ok,fail)=>{
    const args=withPreview?[entry,'--serve','--preview']:[entry,'--serve'];
    const child=spawn(process.execPath,args,{cwd:dir,detached:true,env:cliEnv,stdio:[withPreview?'pipe':'ignore','ignore','ignore','ipc']});
    if(withPreview)process.stdin.pipe(child.stdin);
    const t=setTimeout(()=>{child.kill();fail(new Error('启动超时，请检查 ~/codex-web doctor'));},45000);
    child.once('message',status=>{
      clearTimeout(t);child.unref();
      if(status==='ready')ok();else fail(new Error(status==='port'?'端口 '+port+' 已占用，请勿在其他网页输入配对码。':'启动失败，请运行 ~/codex-web doctor。'));
    });
    child.once('exit',()=>{clearTimeout(t);fail(new Error('服务已退出'));});
    child.once('error',fail);
  });
}
function terminal(){
  const tmux=onPath('tmux'),session='codex-mobile';
  if(!tmux)throw Error('可选终端模式需要 tmux。网页模式请运行 ~/codex-web。');
  // A private tmux server inherits the same restricted environment as the web
  // worker. Never put proxy values on a command line or attach to an unrelated session.
  const env={...cliEnv,TERM:process.env.TERM||'xterm-256color'};
  const cmd=(args,stdio='inherit')=>spawnSync(tmux,['-L','huawei-codex',...args],{stdio,env}).status;
  if(cmd(['has-session','-t','='+session],'ignore')!==0){
    const {bin}=detect(config);
    const help=spawnSync(bin,['--help'],{env:cliEnv,encoding:'utf8',timeout:5000}).stdout||'';
    const extra=help.includes('--no-daemon')?['--no-daemon']:[];
    if(cmd(['new-session','-d','-s',session,'-c',project,bin,...extra,
      '--sandbox','workspace-write','--ask-for-approval','on-request'])!==0)throw Error('tmux 启动失败。');
  }
  if(process.argv[3]==='--start')return;
  process.exitCode=cmd(['attach-session','-t','='+session])??1;
}
async function main(){
  if(process.getuid()===0)throw Error('请切换到安装本工具的普通用户。');
  const st=lstatSync(dir);
  if(!st.isDirectory()||(st.mode&0o077)!==0 || st.uid!==process.getuid())throw new Error('个人配置目录应由当前账号拥有，权限为 700。');
  if(Buffer.byteLength(socket)>106)throw Error('用户目录路径过长，无法创建私有控制套接字。');
  config=validate(JSON.parse(readFileSync(join(dir,'config.json'),'utf8')), !['stop','status'].includes(action));
  ({project,port}=config);
  cliEnv=cliEnvironment(config);
  if(action==='terminal')return terminal();
  if(action==='doctor'){
    const cli=detect(config);
    console.log(describe(config,cli));
    const check=spawnSync(cli.bin,['login','status'],{cwd:project,env:cliEnv,stdio:'ignore',timeout:6000});
    console.log('登录  '+(check.status===0?'已登录':'未确认，请用同一 Codex 执行 login status'));
    console.log('服务  '+((await control('status'))?'运行中':'未运行'));
    return;
  }
  if(action==='--serve' && process.send)return serve();
  if(!['code','start','stop','status','preview'].includes(action))throw new Error('用法 ~/codex-web [doctor|start|status|stop]');
  let result=await control(action);
  if(action==='preview'){
    if(result!==null||process.stdin.isTTY)throw new Error('请在服务关闭时通过标准输入提供预览。');
    await start(true);console.log('已启动网页和本次临时预览。');return;
  }
  if(action==='start'){
    if(result===null)await start();
    console.log('网页会话运行中。需要配对时运行 ~/codex-web。');return;
  }
  if(action!=='code'){
    console.log(!result?'网页会话未运行':action==='stop'?'网页会话已关闭':'网页会话运行中');return;
  }
  if(result===null){await start();result=await control(action);}
  if(!/^\d{8}$/.test(result))throw new Error('未能获取配对码，请重试。');
  console.log('\n  Codex  ·  手机对话\n  通过 SSH 本地转发打开 http://127.0.0.1:'+port+'/\n  一次性配对码  '+result+'  （10 分钟有效）\n  配对可操作服务器上的 Codex，请勿分享配对码。\n  重新获取请执行 ~/codex-web\n  停止服务并清除临时对话请执行 ~/codex-web stop\n');
}
main().catch(e=>{
  if(process.send)process.send(e.code==='EADDRINUSE'?'port':'error',()=>process.exit(1));
  else {console.error(e.message);process.exitCode=1;}
});
