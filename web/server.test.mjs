import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { createService } from './server.mjs';

async function fixture(t) {
  const bridges = [];
  const service = createService(emit => {
    const bridge = {
      emit, sent: [], answers: [], interrupts: 0, closed: false,
      send(text) { this.sent.push(text); },
      answer(id, allow) { this.answers.push({id, allow}); },
      interrupt() { this.interrupts++; },
      close() { this.closed = true; },
    };
    bridges.push(bridge);
    return bridge;
  }, 0);
  const port = await service.start();
  t.after(() => service.close());
  assert.equal(service.server.address().address, '127.0.0.1');
  const host = '127.0.0.1:' + port;
  let token = '';

  async function post(action, payload = {}, expected = 200, overrides = {}) {
    const body = Buffer.from(JSON.stringify(payload));
    const headers = {
      host, origin: 'http://' + host, 'content-type': 'application/json',
      'content-length': body.length, 'x-session': token, ...overrides,
    };
    const response = await new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, method: 'POST', path: '/api/' + action,
        headers, agent: false, signal: AbortSignal.timeout(4000),
      }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    let data = '';
    response.setEncoding('utf8');
    for await (const chunk of response) data += chunk;
    assert.equal(response.statusCode, expected, action + ' returned HTTP ' + response.statusCode);
    assert.equal(response.headers['cache-control'], 'no-store');
    return JSON.parse(data);
  }

  async function pair(code = service.issue()) {
    ({token} = await post('pair', {code}));
    assert.ok(token);
    return token;
  }

  // Let the server finish registering this request before triggering its wake-up.
  async function startPoll(rev, expected = 200) {
    const ready = new Promise(resolve => {
      service.server.once('request', req => req.once('end', () => setImmediate(resolve)));
    });
    const result = post('poll', {rev}, expected);
    await Promise.race([ready, result]);
    return {result};
  }
  return {service, bridges, post, pair, startPoll};
}

test('rejects invalid hosts, origins, media types and unauthenticated actions', async t => {
  const {service, post, bridges} = await fixture(t);
  const code = service.issue();
  await post('pair', {code}, 403, {host: 'example.invalid'});
  await post('pair', {code}, 403, {origin: 'https://example.invalid'});
  await post('pair', {code}, 403, {'content-type': 'text/plain'});
  for (const action of ['poll', 'send', 'answer', 'new', 'stop', 'logout']) {
    await post(action, {}, 401);
  }
  assert.equal(bridges.length, 0);
});

test('pairing attempts are bounded, codes are single-use, and a new phone revokes the previous session', async t => {
  const {service, pair, post, startPoll} = await fixture(t);
  const locked = service.issue();
  for (let i = 0; i < 8; i++) await post('pair', {code: '00000000'}, 403);
  await post('pair', {code: locked}, 410);
  const code = service.issue();
  const first = await pair(code);
  await post('pair', {code}, 410);
  const poll = await startPoll((await post('poll')).rev, 401);
  const second = await pair();
  assert.notEqual(first, second);
  assert.deepEqual(await poll.result, {});
  await post('poll', {}, 401, {'x-session': first});
  await post('poll');
  await post('logout');
  await post('poll', {}, 401);
});

test('Chinese messages survive round trips, retries are idempotent and busy turns cannot be replaced', async t => {
  const {pair, post, bridges, startPoll} = await fixture(t);
  await pair();
  const first = {id: 'mobile-001', text: '  你好，测试中文输入。  '};
  const second = {id: 'mobile-002', text: '再试一次'};
  await post('send', {...first, text: '   '}, 400);
  await post('send', {...first, id: 'bad'}, 400);
  await post('send', first);
  await post('send', first);
  await post('send', second, 409);
  await post('new', {}, 409);
  const [bridge] = bridges;
  const state = await post('poll');
  assert.equal(state.busy, true);
  assert.deepEqual(state.messages.map(m => m.text), [first.text.trim()]);
  const poll = await startPoll(state.rev);
  bridge.emit({type: 'message', id: 'a', text: '你'});
  const updated = await poll.result;
  assert.ok(updated.rev > state.rev);
  assert.equal(updated.messages.at(-1).text, '你');
  bridge.emit({type: 'message', id: 'a', text: '你好', final: true});
  bridge.emit({type: 'done'});
  await post('send', first);
  const finished = await post('poll');
  assert.equal(finished.busy, false);
  assert.deepEqual(finished.messages.map(m => m.text), [first.text.trim(), '你好']);
  await post('send', second);
  await post('stop');
  assert.equal(bridge.interrupts, 1);
  assert.deepEqual(bridge.sent, [first.text.trim(), second.text]);
});

test('approval requires an explicit decision on a pending, faithfully displayed command', async t => {
  const {pair, post, bridges} = await fixture(t);
  await pair();
  await post('send', {id: 'approve-001', text: '测试审批'});
  const [bridge] = bridges;
  const yes = {id: 'one', allow: true};
  await post('answer', yes, 409);
  bridge.emit({type: 'approval', id: 'one', command: 'pwd'});
  await post('answer', {id: 'one', allow: 'true'}, 409);
  await post('answer', yes, 401, {'x-session': 'invalid'});
  assert.equal((await post('poll')).approvals[0].command, 'pwd');
  await post('answer', yes);
  await post('answer', yes, 409);
  bridge.emit({type: 'approval', id: 'two', command: 'echo \u202eabc'});
  await post('answer', {id: 'two', allow: true}, 400);
  const no = {id: 'two', allow: false};
  await post('answer', no);
  assert.deepEqual(bridge.answers, [yes, no]);
  assert.deepEqual((await post('poll')).approvals, []);
});

test('new chat closes the old bridge and ignores its late messages and approvals', async t => {
  const {pair, post, bridges} = await fixture(t);
  await pair();
  const input = {id: 'reset-001', text: '测试新对话'};
  await post('send', input);
  const [old] = bridges;
  old.emit({type: 'done'});
  await post('new');
  assert.equal(old.closed, true);
  assert.deepEqual((await post('poll')).messages, []);
  await post('send', input);
  assert.deepEqual(bridges[1].sent, [input.text]);
  const state = await post('poll');
  old.emit({type: 'message', id: 'late', text: 'stale'});
  old.emit({type: 'approval', id: 'old', command: 'pwd'});
  old.emit({type: 'done'});
  assert.deepEqual(await post('poll'), state);
});
