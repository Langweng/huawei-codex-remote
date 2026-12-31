import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from './server.mjs';

const profile = mkdtempSync('/tmp/synthetic-choices-');
const projectName = 'example'.repeat(14);
const project = profile + '/' + projectName;
const requests = [], replies = [];
let progress;
const metric = {
  id:'metric', header:'指标', question:'选哪个？',
  options:[{label:'EPE',description:'误差'},{label:'Loss',description:'损失'}],
  isOther:false, isSecret:false,
};
const detail = {id:'detail',header:'说明',question:'补充？',options:null,isOther:false,isSecret:false};
const service = createService(emit => ({
  send(text) {
    requests.push(text);
    if(requests.length===3){
      emit({type:'message',id:'async-1',text:'选择训练还是验证？\n- 训练\n- 验证',
        final:true,questions:[{title:'选择训练还是验证？',options:['训练','验证']}]});
      emit({type:'done'});
      return;
    }
    if(requests.length>3){
      emit({type:'message',id:'follow',text:'已收到选择',final:true});
      emit({type:'done'});
      return;
    }
    const first = requests.length === 1;
    const questions = first ? [metric, detail] : [{
      ...metric, question:'自定义指标？',
      options:[{label:'EPE',description:'<b data-probe="literal">误差</b>'},metric.options[1]],
    }];
    emit({type:'question', id:first ? 'q1' : 'q2', blocking:true, questions:structuredClone(questions)});
    progress = () => emit({type:'message',id:'status',text:'轮询更新成功',final:false});
  },
  async reply(id, answers) {
    replies.push({id, answers:structuredClone(answers)});
    await delay(110);
    emit({type:'resolved',id});
    emit({type:'message',id:'complete-' + id,text:'已确认 ' + id,final:true});
    emit({type:'done'});
  },
  close() {},
}), 0, {project});

let chrome;
try {
  mkdirSync(project);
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
  async function until(label, fn, timeout = 8000) {
    const deadline = Date.now() + timeout;
    do {
      if (await js(fn)) return;
      await delay(50);
    } while (Date.now() < deadline);
    throw Error('Timed out: ' + label);
  }
  const size = width => call('Emulation.setDeviceMetricsOverride',
    {width, height:760, deviceScaleFactor:1, mobile:true});
  const settle = () => js(async () => {
    await document.fonts.ready;
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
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
  await size(320);
  await call('Page.navigate', {url:origin + '/'});
  await until('pairing form', () => document.readyState === 'complete' && !!document.getElementById('code'));
  await js(code => {
    document.getElementById('code').value = code;
    document.getElementById('pair').requestSubmit();
  }, service.issue());
  await until('paired', () => document.getElementById('state').textContent.includes('已连接'));
  await settle();
  assert.ok(await js(name => {
    const hint = document.getElementById('projectName');
    const title = document.getElementById('title');
    return hint.textContent === name && hint.scrollWidth <= hint.clientWidth &&
      title.textContent === 'Codex · ' + name && title.scrollWidth > title.clientWidth &&
      getComputedStyle(title).textOverflow === 'ellipsis' && document.documentElement.scrollWidth <= innerWidth;
  }, projectName), 'long project basename wraps in the welcome area and truncates in the header at 320px');
  await size(360);
  assert.ok(await js(() => {
    [...document.querySelectorAll('#empty button')].find(b=>b.textContent==='试试选择题').click();
    return document.getElementById('text').value.includes('交互式提问工具');
  }));
  assert.equal(requests.length,0);

  async function send(text) {
    await js(text => {
      const box = document.getElementById('text');
      box.value = text;
      box.dispatchEvent(new Event('input', {bubbles:true}));
      document.getElementById('send').click();
    }, text);
    await until('one visible form', () => document.querySelectorAll('#questions .question-card').length === 1 &&
      !!document.querySelector('#questions .question-card')?.getClientRects().length);
    await settle();
  }
  async function checkEmptyCard(textareas) {
    const stats = await js(() => {
      const card = document.querySelector('#questions .question-card');
      const fields = [...card.querySelectorAll('textarea')];
      const options = [...card.querySelectorAll('button.question-option')];
      return {
        form:card.matches('form') || !!card.querySelector('form'),
        choices:options.length, fields:fields.length,
        labels:options.every((b, i) => b.textContent.includes(i ? 'Loss' : 'EPE')),
        selected:options.some(b => b.matches('[aria-pressed=true],[aria-checked=true],[aria-selected=true],.selected,.active,.chosen,.on')),
        empty:fields.every(f => f.value === ''),
        submit:!!card.querySelector('button.question-submit'),
      };
    });
    assert.deepEqual(stats, {form:true, choices:2, fields:textareas, labels:true, selected:false, empty:true, submit:true});
  }
  async function submit(id) {
    await until('manual submit enabled', () => !document.querySelector('#questions .question-submit').disabled);
    await js(() => {
      const button = document.querySelector('#questions .question-submit');
      button.click();
      button.click();
    });
    await until('confirmed ' + id, () => !document.querySelector('#questions .question-card') &&
      !document.getElementById('send').hidden && document.getElementById('progress').hidden);
    assert.ok(await js(id => document.getElementById('messages').textContent.includes('已确认 ' + id), id));
    await settle();
  }

  await send('测试选项与文字');
  await checkEmptyCard(2);
  assert.ok(await js(() => {
    const card = document.querySelector('#questions .question-card');
    return ['选哪个？','补充？','误差','损失'].every(s => card.innerText.includes(s));
  }), 'questions and descriptions visible together');
  for (const width of [320,392]) {
    await size(width);
    await settle();
    const layout = await js(() => {
      const area = document.getElementById('scroll');
      const card = document.querySelector('#questions .question-card');
      const bounds = card.getBoundingClientRect();
      return {
        viewport:innerWidth,
        pageOverflow:Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - innerWidth,
        areaOverflow:area.scrollWidth - area.clientWidth,
        cardOverflow:card.scrollWidth - card.clientWidth,
        visible:bounds.left >= -1 && bounds.right <= innerWidth+1,
      };
    });
    assert.equal(layout.viewport, width);
    assert.ok(layout.pageOverflow <= 1 && layout.areaOverflow <= 1 && layout.cardOverflow <= 1 && layout.visible,
      'question card fits the phone viewport at ' + width);
  }
  assert.equal(replies.length, 0);
  console.log('PASS simultaneous questions and descriptions, no defaults, 320/392px mobile layout');

  await js(() => {
    const card = document.querySelector('#questions .question-card');
    const option = card.querySelector('.question-option');
    option.click();
    const field = [...card.querySelectorAll('textarea')].at(-1);
    field.focus();
    field.value = 'some text';
    field.dispatchEvent(new Event('input', {bubbles:true}));
    field.setSelectionRange(4, 4);
    window.focusedDraft = field;
    window.chosenOption = option;
  });
  progress();
  await until('mock progress in same turn', () => document.getElementById('messages').textContent.includes('轮询更新成功'));
  await js(() => window.dispatchEvent(new Event('online')));
  await delay(300);
  assert.equal(replies.length, 0);
  assert.ok(await js(() => {
    const field = window.focusedDraft;
    return field.isConnected && document.activeElement === field && field.value === 'some text' &&
      field.selectionStart === 4 && field.selectionEnd === 4 && window.chosenOption.isConnected;
  }), 'poll retained the focused input, cursor and choice');
  await submit('q1');
  assert.deepEqual(replies, [{id:'q1',answers:{metric:{answers:['EPE']},detail:{answers:['some text']}}}]);
  console.log('PASS choice, focused draft and caret across poll, explicit submit, double-tap deduplicated');

  await send('测试自定义输入');
  await checkEmptyCard(1);
  assert.ok(await js(() => {
    const card = document.querySelector('#questions .question-card');
    return card.textContent.includes('自定义指标？') && card.textContent.includes('data-probe') &&
      !card.querySelector('[data-probe]') && !card.textContent.includes('some text');
  }), 'second question is clean, and option HTML remains inert');
  assert.equal(replies.length, 1);
  await js(() => { window.preReload = true; });
  await call('Page.reload', {ignoreCache:true});
  await delay(400);
  await until('unanswered question restored after reload', () => !window.preReload &&
    document.readyState === 'complete' && !!document.querySelector('#questions .question-card') &&
    document.getElementById('state').textContent.includes('已连接'));
  await checkEmptyCard(1);
  assert.equal(replies.length, 1);
  assert.equal(requests.length, 2);
  await js(() => {
    const input = document.querySelector('#questions .question-card textarea');
    input.focus();
    input.value = '自定义中文指标';
    input.dispatchEvent(new Event('input', {bubbles:true}));
  });
  await delay(250);
  assert.equal(replies.length, 1);
  await submit('q2');
  await js(() => {
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true}));
  });
  await delay(450);
  assert.deepEqual(requests, ['测试选项与文字', '测试自定义输入']);
  assert.deepEqual(replies, [
    {id:'q1',answers:{metric:{answers:['EPE']},detail:{answers:['some text']}}},
    {id:'q2',answers:{metric:{answers:['自定义中文指标']}}},
  ]);
  assert.equal(await js(() => document.querySelectorAll('#questions .question-card').length), 0);
  console.log('PASS inert markup, fresh second form, reload pending question, custom text without isOther, no replay');
  await send('模拟异步问题');
  await js(() => document.querySelectorAll('#questions .question-option')[1].click());
  await until('async follow-up ready', () => {
    const button=document.querySelector('#questions .question-submit');
    return !button.disabled && button.textContent==='发送回答';
  });
  assert.equal(requests.length,3);
  await js(() => document.querySelector('#questions .question-submit').click());
  await until('async answer received', () => document.getElementById('messages').textContent.includes('已收到选择')
    && !document.querySelector('#questions .question-card'));
  assert.deepEqual(requests.slice(3),['选择训练还是验证？\n验证']);
  console.log('PASS example draft, async question after completion and explicit follow-up');
  assert.equal(jsErrors, 0, 'browser exceptions');
  assert.deepEqual(await js(() => window.cspIssues), [], 'CSP violations');
  assert.equal(external, 0, 'external requests attempted');
  assert.equal(assetErrors, 0, 'failed page or asset requests');
  await call('Browser.close', {}, null).catch(() => {});
} finally {
  service.close();
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    await new Promise(resolve => { chrome.once('exit', resolve); chrome.kill(); });
  }
  rmSync(profile, {recursive:true, force:true});
}
