import {existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, mkdirSync, readdirSync, rmdirSync, unlinkSync} from 'node:fs';
import {dirname, isAbsolute, join} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {home,root,marker,validate,detect,describe} from '../web/runtime.mjs';

process.umask(0o077);
const files=['adapter.mjs','history.mjs','images.mjs','launcher.mjs','questions.mjs','runtime.mjs','server.mjs',
  'index.html','rich.js','ui.js','ui.css','LICENSE-FONTS.txt','LICENSE'];
const src=fileURLToPath(new URL('../web/',import.meta.url));
const wrappers=['codex-web','codex-mobile'];
const usage='bash install.sh --project "/项目绝对路径" [--port 18427] [--codex /绝对路径/codex] [--proxy http://127.0.0.1:端口] [--no-history]\n'+
  'bash install.sh --update [--project /绝对路径] [--port 端口] [--history|--no-history] [--auto-codex] [--no-proxy]\n'+
  'bash install.sh --uninstall';
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
function wrapper(name){
  const run=name==='codex-mobile'?' terminal':'';
  return '#!/bin/sh\n# '+marker+' '+name+'\nset -eu\numask 077\n'+
    'PATH='+quote(dirname(process.execPath))+':"$PATH"; export PATH\n'+
    'exec '+quote(process.execPath)+' "$HOME/.local/share/huawei-codex-remote/launcher.mjs"'+run+' "$@"\n';
}
function check(ok,reason){if(!ok)throw Error(reason);}
function inspect(path){return lstatSync(path,{throwIfNoEntry:false});}
function main(){
  const {values:o}=parseArgs({options:{
    project:{type:'string'},port:{type:'string'},codex:{type:'string'},proxy:{type:'string'},
    ...Object.fromEntries(['help','update','uninstall','history','no-history','no-proxy','auto-codex'].map(k=>[k,{type:'boolean'}])),
  }});
  if(o.help)return console.log(usage);
  check(process.platform==='linux'&&process.getuid!==undefined,'目前仅支持 Linux 服务器。');
  check(process.getuid()!==0,'请以运行 Codex 的普通用户安装，勿使用 root 或 sudo。');
  check(!(o.update&&o.uninstall)&&!(o.history&&o['no-history'])&&!(o.codex&&o['auto-codex'])&&!(o.proxy&&o['no-proxy']),usage);
  const current=inspect(root);
  const existing=!!current;
  const cfgPath=join(root,'config.json');
  let config={format:marker,project:null,port:18427,bin:null,proxy:null,history:true};
  if(existing){
    check(current.isDirectory()&&current.uid===process.getuid()&&!(current.mode&0o077),'安装目录权限或所有者异常，未修改。');
    check(o.update||o.uninstall,'已有安装。请先运行 ~/codex-web status，停止后用 --update 更新，避免覆盖。');
    check(inspect(cfgPath)?.isFile(),'缺少原配置，未修改。');
    config=validate(JSON.parse(readFileSync(cfgPath,'utf8')),false);
    for(const f of readdirSync(root)){
      const file=inspect(join(root,f));
      check(!file.isSocket(),'网页进程可能仍在运行。请在各主机确认 ~/codex-web status，停止后再操作。');
      check([...files,'config.json'].includes(f)&&file.isFile()&&file.uid===process.getuid(),'安装目录有未知文件，已停止以保留数据。');
    }
  }else check(!o.update&&!o.uninstall,'当前没有安装本项目。');
  for(const name of wrappers){
    const file=join(home,name),st=inspect(file);
    if(st)check(existing&&st.isFile()&&st.uid===process.getuid()&&readFileSync(file,'utf8').startsWith('#!/bin/sh\n# '+marker+' '+name+'\n'),
      '~/'+name+' 已由其他程序使用，未覆盖。');
  }
  if(o.uninstall){
    for(const name of wrappers)if(inspect(join(home,name)))unlinkSync(join(home,name));
    for(const file of readdirSync(root))unlinkSync(join(root,file));
    rmdirSync(root);
    console.log('已移除本工具及其配置。保留项目、Codex 历史、登录和 SSH 密钥。');return;
  }
  if(o.project!==undefined){
    check(isAbsolute(o.project),'项目路径请使用绝对路径，例如 --project "$HOME/my-project"。');
    config.project=realpathSync(o.project);
  }
  check(config.project,usage);
  if(o.port!==undefined)config.port=Number(o.port);
  if(o.codex!==undefined)config.bin=o.codex;
  if(o['auto-codex'])config.bin=null;
  if(o.proxy!==undefined)config.proxy=o.proxy;
  if(o['no-proxy'])config.proxy=null;
  if(o.history||o['no-history'])config.history=!!o.history;
  validate(config);
  check(config.project!==realpathSync(home),'请指定具体工作项目，不要将整个个人主目录作为新对话的工作区。');
  check(Buffer.byteLength(join(root,'000000000000.sock'))<=106,'用户主目录路径过长，请使用较短的 HOME。');
  const cli=detect(config);
  console.log(describe(config,cli));
  const parent=dirname(root);
  mkdirSync(parent,{mode:0o700,recursive:true});
  const stage=mkdtempSync(join(parent,'.phone-install-'));
  const fresh=join(stage,'new'),backup=join(stage,'previous');
  mkdirSync(fresh,{mode:0o700});
  const moved=[],added=[];
  let swapped=false;
  try{
    for(const file of files)writeFileSync(join(fresh,file),readFileSync(join(src,file==='LICENSE'?'../LICENSE':file)),{mode:0o600});
    writeFileSync(join(fresh,'config.json'),JSON.stringify(config,null,2)+'\n',{mode:0o600});
    if(existing)renameSync(root,backup);
    renameSync(fresh,root);swapped=true;
    for(const name of wrappers){
      const path=join(home,name);
      if(existing&&inspect(path)){renameSync(path,join(stage,name));moved.push(name);}
      writeFileSync(path,wrapper(name),{mode:0o700,flag:'wx'});added.push(name);
    }
  }catch(error){
    for(const name of added)unlinkSync(join(home,name));
    for(const name of moved)renameSync(join(stage,name),join(home,name));
    if(swapped)renameSync(root,fresh);
    if(existsSync(backup))renameSync(backup,root);
    throw error;
  }
  rmSync(stage,{recursive:true,force:true});
  console.log('安装完成。运行 ~/codex-web doctor 检查环境，再在自己的 SSH 终端执行 ~/codex-web 获取配对码。');
}
try{main();}catch(e){console.error(e.message);process.exitCode=1;}
