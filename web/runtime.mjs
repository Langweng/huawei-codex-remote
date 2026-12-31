// Linux only. Only inspect executables chosen by the operator, in the official
// VS Code extension folders or on PATH. No shell evaluation or npm downloads.
import {spawnSync} from 'node:child_process';
import {accessSync, constants, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';

export const home=homedir();
export const root=join(home,'.local/share/huawei-codex-remote');
export const marker='huawei-codex-remote-v1';
export const version='1.0.0';
export function validate(config, checkProject=true){
  if(config.format!==marker)throw Error('配置不匹配，请重新检查安装目录。');
  if(!Number.isInteger(config.port)||config.port<1024||config.port>65535)
    throw Error('请选择 1024 到 65535 之间的整数端口。');
  if(!isAbsolute(config.project)||config.project==='/'||/[\x00-\x1f\x7f]/.test(config.project))
    throw Error('请指定实际项目的绝对目录，不能使用根目录。');
  if(checkProject){
    try{
      if(realpathSync(config.project)!==config.project||!statSync(config.project).isDirectory())throw Error();
      accessSync(config.project,constants.R_OK|constants.X_OK);
    }catch{throw Error('项目目录不存在、位置已变或不可访问，请重新指定 --project。');}
  }
  if(config.bin&&!isAbsolute(config.bin))throw Error('--codex 需要可执行文件的绝对路径。');
  if(config.proxy){
    let url;
    try{url=new URL(config.proxy);}catch{}
    if(!url||!['http:','https:'].includes(url.protocol)||url.hostname!=='127.0.0.1'||!url.port||
        url.href!==url.origin+'/')throw Error('--proxy 仅支持 http(s)://127.0.0.1:端口，不可带凭据。');
  }
  return config;
}
export function cliEnvironment(config){
  const env={HOME:home,PATH:process.env.PATH,LANG:'C.UTF-8',LC_ALL:'C.UTF-8',SHELL:'/bin/bash'};
  for(const key of ['USER','LOGNAME','CODEX_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS',
    'NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','ALL_PROXY',
    'https_proxy','http_proxy','no_proxy','all_proxy']){
    if(process.env[key])env[key]=process.env[key];
  }
  if(config.proxy){
    env.https_proxy=env.http_proxy=env.HTTPS_PROXY=env.HTTP_PROXY=config.proxy;
    env.no_proxy=env.NO_PROXY='localhost,127.0.0.1,::1';
  }
  return env;
}
export function onPath(name){
  return (process.env.PATH||'').split(':').filter(isAbsolute).map(d=>join(d,name)).find(executable);
}
function executable(file){
  try{accessSync(file,constants.X_OK);return statSync(file).isFile();}catch{return false;}
}
function candidates(config){
  if(config.bin)return [config.bin];
  const bins=[];
  for(const folder of ['.vscode-server','.vscode-server-insiders']){
    const base=join(home,folder,'extensions');
    if(!existsSync(base))continue;
    const arch=process.arch==='arm64'?['linux-aarch64','linux-arm64']:['linux-x86_64','linux-x64'];
    for(const dir of readdirSync(base).filter(x=>/^openai\.chatgpt-\d[\w.-]*$/.test(x))
      .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))){
      for(const platform of arch)bins.push(join(base,dir,'bin',platform,'codex'));
    }
  }
  bins.push(onPath('codex'));
  return [...new Set(bins.filter(Boolean))];
}
export function detect(config){
  const scratch=mkdtempSync(join(tmpdir(),'phone-cli-'));
  let partial;
  try{
    const env={HOME:scratch,CODEX_HOME:scratch,PATH:process.env.PATH,LANG:'C.UTF-8'};
    for(const [index,bin] of candidates(config).filter(executable).entries()){
      const run=(...args)=>spawnSync(bin,args,{env,cwd:scratch,encoding:'utf8',timeout:10000,stdio:['ignore','pipe','ignore']});
      const release=run('--version').stdout?.match(/codex-cli\s+([0-9][a-z0-9.+-]*)/i)?.[1];
      if(!release)continue;
      const schema=resolve(scratch,'schema'+index);
      if(run('app-server','generate-json-schema','--out',schema).status!==0)continue;
      const fields=method=>JSON.parse(readFileSync(join(schema,'v2',method+'.json'),'utf8')).properties;
      try{
        const start=fields('ThreadStartParams'),list=fields('ThreadListParams');
        if(!start.ephemeral||!start.approvalsReviewer||!start.sandbox)continue;
        const compatible=!!(list.currentAccountOnly&&list.includedThreadIds&&
          existsSync(join(schema,'v2/ThreadTurnsListParams.json'))&&fields('ThreadResumeParams').approvalsReviewer);
        const enableInput=/^default_mode_request_user_input\s/m.test(run('features','list').stdout||'');
        const result={bin,release,compatible,enableInput};
        if(compatible)return result;
        partial??=result;
      }catch{continue;}
    }
    if(partial)return partial;
    throw Error('找不到兼容的 Codex app-server。请更新 Codex CLI 或服务器上的 VS Code Codex 扩展，或指定 --codex 绝对路径。');
  }finally{rmSync(scratch,{recursive:true,force:true});}
}
export function describe(config,cli){
  const history=!config.history?'用户已关闭':cli.compatible?'已启用当前账号过滤':'已关闭，当前 CLI 缺少安全的历史查询接口，请升级 Codex';
  return [
    'Huawei Codex Remote '+version+' · Node '+process.versions.node,
    '项目  '+config.project,
    'Codex  '+cli.release+'  '+cli.bin,
    '历史  '+history,
    '代理  '+(config.proxy?'指定的本地代理':(Object.keys(process.env).some(k=>/^(https?|all)_proxy$/i.test(k))?'继承终端代理':'未配置')),
    '手机本地转发  127.0.0.1:'+config.port+' → 127.0.0.1:'+config.port,
  ].join('\n');
}
