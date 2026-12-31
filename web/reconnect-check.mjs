import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from './server.mjs';

const profile = mkdtempSync('/tmp/synthetic-reconnect-');
const sent = [];
const service = createService(emit => ({
  send(text) {
    const id = 'fake-' + sent.push(text);
    setTimeout(() => {
      emit({type:'message', id, text:'模拟回复 ' + id, final:true});
      emit({type:'done'});
    }, 75);
  },
  close() {},
}), 0, {project:profile});

// Install before the page's first request. Only synthetic request IDs are tracked.
function instrument() {
  const raw = window.fetch.bind(window), active = new Set(), ids = new Set();
  const state = window.check = {
    polls:0, failures:0, sends:0, dropped:0, confirmations:0, offline:false,
    next:'', release:null,
    pending:() => [...active].filter(c => !c.signal.aborted).length,
    disconnect() {
      state.offline = true;
      for (const controller of active) controller.abort(new TypeError('Synthetic disconnection'));
    },
    draft(text) {
      const el = document.getElementById('text');
      el.value = text;
      el.dispatchEvent(new Event('input', {bubbles:true}));
    },
  };
  window.fetch = async (url, init = {}) => {
    const path = new URL(url, location.href).pathname;
    if (path === '/api/send') {
      state.sends++;
      const mode = state.next;
      state.next = '';
      if (mode === 'notSent') throw new TypeError('Synthetic request did not reach server');
      if (mode === 'edit') await new Promise(resolve => { state.release = resolve; });
      if (!mode) return raw(url, init);
      ids.add('u:' + JSON.parse(init.body).id);
      // The server really accepted the request, but the UI gets no acknowledgement.
      const result = await raw(url, init);
      if (!result.ok) return result;
      await result.arrayBuffer();
      state.dropped++;
      throw new TypeError('Synthetic lost response');
    }
    if (path !== '/api/poll') return raw(url, init);
    state.polls++;
    if (state.offline) {
      state.failures++;
      throw new TypeError('Synthetic network outage');
    }
    const controller = new AbortController();
    const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
    active.add(controller);
    try {
      const response = await raw(url, {...init, signal});
      if (response.ok && ids.size) {
        const data = await response.clone().json();
        for (const m of data.messages || []) if (ids.delete(m.id)) state.confirmations++;
      }
      return response;
    } finally {
      active.delete(controller);
    }
  };
}

let chrome;
try {
  const port = await service.start();
  chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome', [
    '--headless=new', '--no-first-run', '--disable-dev-shm-usage', '--disable-sync',
    '--disable-gpu', '--disable-extensions', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--remote-debugging-pipe',
    '--user-data-dir=' + profile, 'about:blank',
  ], {env:{HOME:profile, PATH:process.env.PATH, LANG:'C.UTF-8'},
      stdio:['ignore','ignore','ignore','pipe','pipe']});
  let seq = 0, buffer = '', sid, jsErrors = 0;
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
  async function onePoll() {
    await until('one pending poll', () => window.check.pending() === 1);
    await delay(500);
    assert.equal(await js(() => window.check.pending()), 1, 'single long poll at rest');
  }
  const {targetId} = await call('Target.createTarget', {url:'about:blank'});
  sid = (await call('Target.attachToTarget', {targetId, flatten:true})).sessionId;
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Page.bringToFront');
  await call('Emulation.setDeviceMetricsOverride', {width:360, height:760, deviceScaleFactor:1, mobile:true});
  await call('Page.addScriptToEvaluateOnNewDocument', {source:'(' + instrument.toString() + ')()'});
  await call('Page.navigate', {url:'http://127.0.0.1:' + port + '/'});
  await until('pairing UI', () => document.readyState === 'complete' && !!document.getElementById('code'));
  await js(code => {
    document.getElementById('code').value = code;
    document.getElementById('pair').requestSubmit();
  }, service.issue());
  await until('initial connection', () => document.getElementById('state').textContent.includes('已连接'));
  await js(() => {
    window.check.draft('一号消息');
    document.getElementById('send').click();
  });
  await until('first response', () => document.getElementById('messages').textContent.includes('模拟回复 fake-1') &&
    document.getElementById('text').value === '' && !document.getElementById('send').hidden);
  await onePoll();

  await js(() => {
    window.check.draft('二号消息');
    window.check.disconnect();
  });
  await until('offline controls', () => window.check.failures > 0 &&
    document.getElementById('state').textContent.includes('重连') &&
    document.getElementById('send').disabled &&
    !!document.getElementById('reconnect')?.getClientRects().length &&
    !document.getElementById('reconnect').disabled);
  assert.equal(await js(() => document.getElementById('text').value), '二号消息');
  assert.equal(sent.length, 1);
  await js(() => {
    window.check.offline = false;
    document.getElementById('reconnect').click();
  });
  await until('immediate manual recovery', () => document.getElementById('state').textContent.includes('已连接') &&
    !document.getElementById('send').disabled, 2500);
  await onePoll();
  await js(() => {
    window.check.beforeWake = window.check.polls;
    for (let i = 0; i < 3; i++) window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true}));
  });
  await until('resume refresh', () => window.check.polls > window.check.beforeWake &&
    document.getElementById('state').textContent.includes('已连接'), 3000);
  await onePoll();
  assert.equal(await js(() => document.getElementById('text').value), '二号消息');
  assert.equal(await js(() => window.check.sends), 1);
  console.log('PASS offline draft, disabled send, reconnect and one poll after repeated wake events');

  await js(() => {
    window.check.next = 'drop';
    document.getElementById('send').click();
  });
  await until('accepted message matched by ID after lost acknowledgement', () =>
    window.check.dropped === 1 && window.check.confirmations === 1 &&
    document.getElementById('text').value === '' &&
    document.getElementById('messages').textContent.includes('模拟回复 fake-2') &&
    !document.getElementById('send').hidden);
  await onePoll();
  assert.equal(await js(() => window.check.sends), 2);
  assert.deepEqual(sent, ['一号消息','二号消息']);
  console.log('PASS lost acknowledgement reconciled by poll, exact draft cleared, single submission');

  await js(() => {
    window.check.draft('三号消息');
    window.check.next = 'edit';
    document.getElementById('send').click();
  });
  await until('delayed send', () => !!window.check.release);
  await js(() => {
    window.check.draft('新的草稿');
    window.check.release();
  });
  await until('confirmation with changed draft', () => window.check.dropped === 2 &&
    window.check.confirmations === 2 && document.getElementById('messages').textContent.includes('模拟回复 fake-3') &&
    !document.getElementById('send').hidden && !document.getElementById('send').disabled);
  await onePoll();
  assert.equal(await js(() => document.getElementById('text').value), '新的草稿');
  assert.equal(await js(() => window.check.sends), 3);
  assert.deepEqual(sent, ['一号消息','二号消息','三号消息']);
  assert.equal(jsErrors, 0);
  console.log('PASS changed draft preserved, no automatic resend, no page exceptions');
  await js(() => {
    window.check.next = 'notSent';
    document.getElementById('send').click();
  });
  await until('draft retained after missing request', () =>
    document.getElementById('alert').textContent.includes('待确认') &&
    !document.getElementById('send').disabled && document.getElementById('text').value === '新的草稿');
  assert.equal(sent.length,3);
  await js(() => document.getElementById('send').click());
  await until('manual retry completed', () => document.getElementById('messages').textContent.includes('模拟回复 fake-4') &&
    document.getElementById('text').value === '');
  assert.equal(sent.length,4);
  await onePoll();
  await js(() => window.check.disconnect());
  await until('auto recover waiting', () => document.getElementById('state').textContent.includes('重连'));
  await js(() => {window.check.offline=false;});
  await until('auto recovery', () => document.getElementById('state').textContent.includes('已连接'),3500);
  await onePoll();
  assert.equal(sent.length,4);
  console.log('PASS missing POST with manual retry, auto recovery with no user gesture');
  await call('Browser.close', {}, null).catch(() => {});
} finally {
  service.close();
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    await new Promise(resolve => {
      chrome.once('exit', resolve);
      chrome.kill();
    });
  }
  rmSync(profile, {recursive:true, force:true});
}
