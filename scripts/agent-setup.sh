#!/usr/bin/env bash
# Install and health-check only. Never emit a login code, read history or send a prompt.
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ "${1:-}" != --project || $# -lt 2 ]]; then
    echo '用法  bash scripts/agent-setup.sh --project "$PROJECT" [--port 18427] [--no-history]' >&2
    exit 2
fi
for arg in "$@"; do
    case "$arg" in --help|--update|--uninstall) echo '仅适用于首次部署。' >&2; exit 2;; esac
done
bash install.sh "$@"
"$HOME/codex-web" doctor
"$HOME/codex-web" start
"$HOME/codex-web" status
node --input-type=module <<'JS'
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
const root=join(homedir(),'.local/share/huawei-codex-remote');
const {port}=JSON.parse(readFileSync(join(root,'config.json'),'utf8'));
const base='http://127.0.0.1:'+port;
const local=async(path,options={})=>fetch(base+path,{...options,signal:AbortSignal.timeout(5000),redirect:'error'});
for (const file of ['index.html','ui.css','ui.js','rich.js']) {
  const r=await local(file==='index.html'?'/':'/'+file);
  if(!r.ok||await r.text()!==readFileSync(join(root,file),'utf8'))throw Error('本机页面校验失败，请勿配对。');
}
const blocked=await local('/api/poll',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:'{}'});
if(blocked.status!==401)throw Error('登录保护检查失败，请勿配对。');
console.log('本机网页校验通过，未配对请求被拒绝。请用户本人在目标服务器运行 ~/codex-web。');
JS
