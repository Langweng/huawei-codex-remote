import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from './server.mjs';

const profile = mkdtempSync('/tmp/synthetic-math-');
const fence = '\x60\x60\x60';
const long = Array.from({length:25}, (_, i) => 'x_{' + (i + 1) + '}^2').join(' + ');
const preview = [
  '行内 $a^2+b^2=c^2$ 与 \\(\\frac{1}{2}\\)。',
  '',
  '$$', '\\begin{bmatrix}1 & 2 \\\\ 3 & 4\\end{bmatrix}', '$$',
  '',
  '\\[' + long + '\\]',
  '',
  '| 名称 | 公式 |', '|:---|---:|', '| 绝对值 | $|x|$ |', '| 幂 | \\(a^n\\) |',
  '',
  fence + 'math', '\\sum_{i=1}^{n} i', fence,
  '',
  '代码 \x60$raw$\x60 原样保留。',
  fence + 'python', 'print("$x$")', fence,
  '',
  'Prices: $5 and $8',
].join('\n');
const response = [
  '模拟回复 $E=mc^2$。',
  '无效公式 $\\notACodexCommand{x}$。',
  '外部链接 $\\href{https://example.invalid/test}{test}$。',
  '外部图片 $\\includegraphics{https://example.invalid/test.png}$。',
].join('\n\n');
const thread = {id:'synthetic-thread', title:'模拟历史', cwd:profile, source:'vscode', updatedAt:1717171717,
  model:'demo-2', effort:'medium'};
const catalog = {
  defaults:async () => ({model:'demo-model', effort:'ultra'}),
  list() { return {threads:[thread], nextCursor:null}; },
  read({cursor}) {
    const text = cursor ? '较早消息 $x+y$' : '最近消息 \\(\\sqrt{x}\\)';
    return {thread, messages:[{id:cursor || 'latest', type:'message', text, final:true}],
      nextCursor:cursor ? null : 'older', active:false, revision:'one'};
  },
  close() {},
};
let submissions = 0;
const service = createService(emit => ({
  send() {
    submissions++;
    emit({type:'settings', model:'demo-1', effort:'high'});
    emit({type:'message', id:'fake', text:'模拟回复 $E=', final:false});
    setTimeout(() => {
      emit({type:'message', id:'fake', text:response, final:true});
      emit({type:'done'});
    }, 150);
  },
  close() {},
}), 0, {project:profile, preview, catalog});

let chrome;
try {
  const origin = 'http://127.0.0.1:' + await service.start();
  chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome', [
    '--headless=new', '--no-first-run', '--disable-dev-shm-usage', '--disable-sync',
    '--disable-gpu', '--disable-extensions', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--remote-debugging-pipe',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--user-data-dir=' + profile, 'about:blank',
  ], {env:{HOME:profile, PATH:process.env.PATH, LANG:'C.UTF-8'},
      stdio:['ignore','ignore','ignore','pipe','pipe']});
  let seq = 0, buffer = '', sid, jsErrors = 0, external = 0, assetErrors = 0;
  const tasks = new Map();
  chrome.on('exit', () => {
    for (const task of tasks.values()) task.reject(Error('Browser exited'));
    tasks.clear();
  });
  chrome.stdio[4].setEncoding('utf8');
  chrome.stdio[4].on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\0')) >= 0;) {
      const packet = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (packet.method === 'Runtime.exceptionThrown') jsErrors++;
      if (packet.method === 'Network.responseReceived' && packet.params.response.status >= 400) assetErrors++;
      if (packet.method === 'Fetch.requestPaused') {
        const {requestId, request} = packet.params;
        if (request.url.startsWith(origin + '/')) {
          call('Fetch.continueRequest', {requestId}).catch(() => {});
        } else {
          external++;
          call('Fetch.failRequest', {requestId, errorReason:'BlockedByClient'}).catch(() => {});
        }
      }
      const task = tasks.get(packet.id);
      if (task) {
        tasks.delete(packet.id);
        if (packet.error) task.reject(Error('CDP command failed'));
        else task.resolve(packet.result);
      }
    }
  });
  function call(method, params = {}, sessionId = sid) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      tasks.set(id, {resolve, reject});
      chrome.stdio[3].write(JSON.stringify({id, sessionId, method, params}) + '\0');
      setTimeout(() => {
        if (tasks.delete(id)) reject(Error('CDP timeout on ' + method));
      }, 8000).unref();
    });
  }
  async function js(fn, ...args) {
    const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
    const result = await call('Runtime.evaluate', {expression, returnByValue:true, awaitPromise:true});
    if (result.exceptionDetails) throw Error('Browser evaluation failed');
    return result.result.value;
  }
  async function until(label, fn, timeout = 8000, ...args) {
    const deadline = Date.now() + timeout;
    do {
      if (await js(fn, ...args)) return;
      await delay(50);
    } while (Date.now() < deadline);
    throw Error('Timed out: ' + label);
  }
  const expectModel = (model, effort) => until('model header ' + model + ' ' + effort, (model, effort) => {
    const label = document.getElementById('modelInfo')?.textContent || '';
    return label.includes(model) && label.includes(effort);
  }, 8000, model, effort);
  const size = width => call('Emulation.setDeviceMetricsOverride',
    {width, height:760, deviceScaleFactor:1, mobile:true});
  const settle = () => js(async () => {
    await document.fonts.ready;
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
  const click = id => js(id => document.getElementById(id).click(), id);
  const {targetId} = await call('Target.createTarget', {url:'about:blank'});
  sid = (await call('Target.attachToTarget', {targetId, flatten:true})).sessionId;
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Network.enable');
  // Catch every HTTP(S) request before dispatch. No real external host is contacted.
  await call('Fetch.enable', {patterns:[{urlPattern:'http*://*', requestStage:'Request'}]});
  await call('Page.addScriptToEvaluateOnNewDocument', {source:
    'window.cspIssues=[];document.addEventListener("securitypolicyviolation",e=>window.cspIssues.push(e.effectiveDirective));'});
  await call('Page.bringToFront');
  await size(360);
  await call('Page.navigate', {url:origin + '/'});
  await until('pairing form', () => document.readyState === 'complete' && !!document.getElementById('code'));
  await js(code => {
    document.getElementById('code').value = code;
    document.getElementById('pair').requestSubmit();
  }, service.issue());
  await until('paired preview', () => !!document.querySelector('#messages .preview-label'));
  await expectModel('demo-model', 'ultra');
  await click('modelLine');
  assert.ok(await js(()=>!document.getElementById('modelNote').hidden &&
    document.getElementById('modelNote').textContent.includes('配置档位')));
  await click('modelLine');
  assert.ok(await js(()=>document.getElementById('modelNote').hidden));
  await settle();
  const previewStats = await js(() => {
    const el = document.querySelector('#messages .message');
    const count = selector => el.querySelectorAll(selector).length;
    return {
      formulas:count('.katex'), displays:count('.math-display .katex'),
      tableRows:count('tbody tr'), tableCells:count('tbody td'), tableMath:count('tbody td .katex'),
      matrix:!!el.querySelector('.katex .mtable, .katex mtable'),
      literalCode:[...el.querySelectorAll('code')].some(c => c.textContent === '$raw$'),
      literalFence:[...el.querySelectorAll('pre')].some(p => p.textContent.includes('print("$x$")')),
      literalPrice:el.textContent.includes('$5 and $8'),
      codeMath:count('pre .katex, code .katex'),
    };
  });
  assert.deepEqual(previewStats, {formulas:7, displays:3, tableRows:2, tableCells:4, tableMath:2,
    matrix:true, literalCode:true, literalFence:true, literalPrice:true, codeMath:0});
  console.log('PASS paired preview: inline and display math, matrix, table with |x|, math fence, literal code and prices');
  const mathDetails=await js(()=>{
    const sample=document.createElement('div');
    const block='\\[\nL_{1}=\\frac16\\sum_{i=0}^{5}\n\\left\\|d_i-\\frac{a-b_i}{6-i}\\right\\|^2\n\\]';
    renderReply(sample,'**损失**\n\\[\nL_0=\\frac{L_{v}}\n{36}+L_t+L_e\n\\]\n含有求和项\n'+block);
    const [a,b]=sample.querySelectorAll('.math-display');
    const detail=[a.querySelectorAll('mfrac').length,b.querySelectorAll('mfrac').length,
      !!b.querySelector('munderover'),b.querySelector('mfrac').textContent];
    renderReply(sample,'半个公式 \\[a+b\n\n'+block);
    return [...detail,sample.textContent.includes('半个公式 \\[a+b'),sample.querySelectorAll('.katex').length];
  });
  assert.deepEqual(mathDetails,[1,2,true,'16',true,1]);
  console.log('PASS multiline losses, compact fraction, sum limits, unclosed formula recovery');
  for (const width of [320, 392]) {
    await size(width);
    await settle();
    const layout = await js(() => {
      const area = document.getElementById('scroll');
      const model = document.getElementById('modelInfo').getBoundingClientRect();
      const wide = [...document.querySelectorAll('#messages .math-display')]
        .find(el => el.scrollWidth > el.clientWidth + 10);
      if (wide) wide.scrollLeft = 100;
      return {
        viewport:innerWidth,
        modelFits:model.width > 0 && model.left >= -1 && model.right <= innerWidth + 1,
        pageOverflow:Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - innerWidth,
        areaOverflow:area.scrollWidth - area.clientWidth,
        pan:!!wide && wide.scrollLeft > 0 && ['auto','scroll'].includes(getComputedStyle(wide).overflowX),
      };
    });
    assert.equal(layout.viewport, width);
    assert.ok(layout.modelFits, 'model header visible within viewport at ' + width);
    assert.ok(layout.pageOverflow <= 1 && layout.areaOverflow <= 1, 'horizontal page overflow at ' + width);
    assert.equal(layout.pan, true, 'long display needs its own pan region at ' + width);
    console.log('PASS mobile width', width, 'isolated math scrolling');
  }
  await size(360);
  await js(() => {
    const box = document.getElementById('text');
    box.value = '模拟提问';
    box.dispatchEvent(new Event('input', {bubbles:true}));
    document.getElementById('send').click();
  });
  await until('live reply', () => document.getElementById('progress').hidden &&
    document.querySelectorAll('#messages .message').length === 2);
  await expectModel('demo-1', 'high');
  await settle();
  const replyStats = await js(() => {
    const reply = [...document.querySelectorAll('#messages .message')].at(-1);
    return {
      math:!!reply.querySelector('.katex'),
      fallback:reply.textContent.includes('\\notACodexCommand'),
      unsafe:reply.querySelectorAll('a[href], img, iframe, object, embed, svg image').length,
    };
  });
  assert.deepEqual(replyStats, {math:true, fallback:true, unsafe:0});
  assert.equal(submissions, 1);
  console.log('PASS live assistant output, readable invalid formula, no active links or graphics');

  await click('history');
  await until('history entry', () => !!document.querySelector('#threads .entry'));
  assert.ok(await js(()=>document.querySelector('#threads .thread-model').textContent.includes('demo-2')));
  await js(() => document.querySelector('#threads .entry').click());
  await until('saved thread', () => !document.getElementById('drawer').open &&
    !document.getElementById('earlier').hidden && document.querySelectorAll('#messages .katex').length === 1);
  await expectModel(thread.model, thread.effort);
  await click('earlier');
  await until('earlier formula', () => document.querySelectorAll('#messages .katex').length === 2);
  await click('history');
  await until('temporary tab', () => document.getElementById('drawer').open &&
    !document.getElementById('temporary').hidden);
  await click('temporary');
  await until('temporary restore', () => !!document.querySelector('.preview-label') &&
    document.querySelectorAll('#messages .katex').length >= 8);
  await expectModel('demo-1', 'high');
  console.log('PASS model and effort: defaults, live settings, saved thread, restored temporary chat');
  await settle();
  assert.equal(submissions, 1);
  assert.equal(jsErrors, 0, 'browser exceptions');
  assert.deepEqual(await js(() => window.cspIssues), [], 'CSP violations');
  assert.equal(external, 0, 'external requests attempted');
  assert.equal(assetErrors, 0, 'failed page or asset requests');
  assert.equal(await js(() => [...document.fonts].filter(f => f.family.includes('KaTeX')&&f.status==='loaded').length),20);
  console.log('PASS history, pagination, return, no JS/CSP errors or external requests');
  await call('Browser.close', {}, null).catch(() => {});
} finally {
  service.close();
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    await new Promise(resolve => { chrome.once('exit', resolve); chrome.kill(); });
  }
  rmSync(profile, {recursive:true, force:true});
}
