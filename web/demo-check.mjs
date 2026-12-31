// Verify both README previews, or regenerate them with "node web/demo-check.mjs --write".
// Only an isolated mock service and a fresh, short-lived browser profile are used.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createService} from './server.mjs';

const comparison = [
  '## 检索质量对比',
  '在同一组查询上，**方案 B** 找到的相关结果最多，误报也最少。',
  '',
  '| 方案 | 精确率 | 召回率 | F1 |',
  '|:---|---:|---:|---:|',
  '| 基线 | 75% | 75% | 75.0% |',
  '| 方案 A | 84% | 78% | 80.9% |',
  '| **方案 B** | **88%** | **84%** | **86.0%** |',
  '',
  '## 如何计算 F1？',
  '用 $P$ 表示精确率，$R$ 表示召回率。',
  '\\[F_1 = \\frac{2PR}{P+R}\\]',
  '方案 B 的 F1 比基线提高了 **11 个百分点**。建议先用 10% 的流量试运行，观察响应时间。',
].join('\n');
const options = [
  {label:'常用关键词', description:'检查热门搜索的前五条结果。'},
  {label:'容易混淆的查询', description:'验证同名条目、缩写和多义词的排序。'},
  {label:'边界情况', description:'覆盖空白、超长文本和特殊字符。'},
];
const model = {model:'demo-model', effort:'high'};
const save = process.argv.includes('--write');
const assets = fileURLToPath(new URL('../docs/assets', import.meta.url));
if (save) {
  assert.equal(await realpath(assets), assets, 'Expected the repository docs/assets directory without symlinks');
}
const profile = await mkdtemp(join(tmpdir(), 'codex-demo-'));
const project = join(profile, 'Atlas');
const service = createService(emit => ({
  send(text) {
    emit({type:'settings', ...model});
    if (text.includes('对比')) {
      emit({type:'message', id:'comparison', text:comparison, final:true});
      emit({type:'done'});
    } else {
      emit({type:'message', id:'plan', text:'我会把测试用例和预期结果放在一起，方便你在改动排序算法后复查。', final:true});
      emit({type:'question', id:'scope', blocking:true, questions:[{
        id:'queries', header:'测试范围', question:'先测哪一类查询？', isSecret:false, isOther:false, options,
      }]});
    }
  },
  close() {},
}), 0, {project, catalog:{defaults:async () => model, close() {}}});

let chrome;
try {
  await mkdir(project);
  const port = await service.start();
  assert.equal(service.server.address().address, '127.0.0.1');
  chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome', [
    '--headless=new', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
    '--disable-sync', '--disable-extensions', '--disable-background-networking', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank',
  ], {env:{HOME:profile, PATH:process.env.PATH, LANG:'C.UTF-8'}, stdio:['ignore','ignore','ignore','pipe','pipe']});
  const pending = new Map();
  let buffer = '', seq = 0, sessionId;
  const exited = new Promise(resolve => chrome.once('close', resolve));
  function fail(error) {
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  }
  chrome.on('error', fail);
  chrome.on('exit', () => fail(Error('Chrome exited')));
  chrome.stdio[4].setEncoding('utf8');
  chrome.stdio[4].on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\0')) >= 0;) {
      const packet = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const task = pending.get(packet.id);
      if (!task) continue;
      pending.delete(packet.id);
      if (packet.error) task.reject(Error(packet.error.message));
      else task.resolve(packet.result);
    }
  });
  function call(method, params = {}, session = sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, {resolve, reject});
      chrome.stdio[3].write(JSON.stringify({id, sessionId:session, method, params}) + '\0');
      setTimeout(() => {if (pending.delete(id)) reject(Error('Chrome timeout: ' + method));}, 10000).unref();
    });
  }
  async function js(fn, ...args) {
    const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
    const packet = await call('Runtime.evaluate', {expression, awaitPromise:true, returnByValue:true});
    if (packet.exceptionDetails) throw Error('Unexpected page exception');
    return packet.result.value;
  }
  async function until(selector) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await js(s => !!document.querySelector(s), selector)) return;
      await delay(60);
    }
    throw Error('Waiting for ' + selector);
  }
  async function capture(name, prompt) {
    const isChat = name === 'chat';
    await call('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme', value:isChat?'light':'dark'}]});
    await js(text => {
      const box = document.getElementById('text');
      box.value = text;
      box.dispatchEvent(new Event('input', {bubbles:true}));
      document.getElementById('send').click();
    }, prompt);
    await until(isChat ? '#messages .math-display .katex' : '#questions .question-option:enabled');
    if (isChat) await until('#new:enabled');
    await js(async question => {
      if (question) document.querySelectorAll('.question-option')[1].click();
      document.activeElement.blur();
      await document.fonts.ready;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    }, !isChat);
    assert.ok(await js(() => document.getElementById('title').textContent === 'Codex · Atlas' &&
      document.getElementById('modelName').textContent === 'demo-model' &&
      document.getElementById('login').hidden && !document.getElementById('chat').hidden));
    const {data} = await call('Page.captureScreenshot', {format:'png'});
    const png = Buffer.from(data, 'base64');
    assert.equal(png.readUInt32BE(16), 824);
    assert.equal(png.readUInt32BE(20), 1712);
    if (save) {
      // Replace the directory entry itself, never write through an existing link.
      const temp = await mkdtemp(join(assets, '.preview-'));
      try {
        await writeFile(join(temp, 'image.png'), png, {flag:'wx'});
        await rename(join(temp, 'image.png'), join(assets, name + '.png'));
      } finally {
        await rm(temp, {recursive:true, force:true});
      }
    }
    console.log((save ? 'Saved' : 'Verified') + ' docs/assets/' + name + '.png');
  }

  const {targetId} = await call('Target.createTarget', {url:'about:blank'});
  sessionId = (await call('Target.attachToTarget', {targetId, flatten:true})).sessionId;
  await call('Page.bringToFront');
  await call('Emulation.setDeviceMetricsOverride', {width:412, height:856, deviceScaleFactor:2, mobile:true});
  await call('Page.navigate', {url:'http://127.0.0.1:' + port + '/'});
  await until('#code');
  await js(async code => {
    if (document.readyState !== 'complete') await new Promise(done => window.addEventListener('load', () => done(), {once:true}));
    document.getElementById('code').value = code;
    document.getElementById('pair').requestSubmit();
  }, service.issue());
  await until('#chat:not([hidden]) #empty:not([hidden])');
  await capture('chat', '对比三版检索算法，哪一版值得试用？');
  await js(() => {
    window.confirm = () => true;
    document.getElementById('new').click();
  });
  await until('#empty:not([hidden])');
  await capture('question', '帮我给搜索服务补一组回归测试。');
  await call('Browser.close', {}, null).catch(() => {});
  await Promise.race([exited, delay(1500, null, {ref:false})]);
} finally {
  service.close();
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    await new Promise(resolve => {chrome.once('exit', resolve); chrome.kill();});
  }
  await rm(profile, {recursive:true, force:true, maxRetries:3});
}
