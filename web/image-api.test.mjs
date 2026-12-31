import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createService } from './server.mjs';

const png = marker => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(marker)]);
const preview = '![预览](plot.png)';

async function fixture(t, sample = preview) {
  const project = await mkdtemp(join(tmpdir(), 'codex-figure-'));
  t.after(() => rm(project, {recursive: true, force: true}));
  const cwd = join(project, 'runs');
  await mkdir(cwd);
  for (const [name, marker] of [
    ['plot.png', 'preview'], ['unlisted.png', 'unlisted'],
    ['runs/plot.png', 'history'], ['runs/旧图 1.png', 'older'],
  ]) await writeFile(join(project, name), png(marker));

  const bridges = [];
  const service = createService(emit => {
    const bridge = {
      emit, sent: [],
      send(text) { this.sent.push(text); },
      read({id, cursor}) {
        const text = cursor ? '[旧图](<旧图 1.png>)' : '![当前](plot.png)';
        return {
          thread: {id, cwd, source: 'vscode', title: '合成历史'},
          messages: [{id: cursor || 'latest', type: 'message', text, final: true}],
          nextCursor: cursor ? null : 'older', active: false, revision: 'r1', latestTurnId: 'turn1',
        };
      },
      close() {},
    };
    bridges.push(bridge);
    return bridge;
  }, 0, {project, preview: sample});
  const origin = 'http://127.0.0.1:' + await service.start();
  t.after(() => service.close());
  let token = '';
  async function post(action, body = {}, expected = 200, session = token) {
    const res = await fetch(origin + '/api/' + action, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
      headers: {origin, 'content-type': 'application/json', 'x-session': session},
    });
    assert.equal(res.status, expected, action + ' returned HTTP ' + res.status);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    if (action !== 'image' || !res.ok) return res.json();
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(Number(res.headers.get('content-length')), bytes.length);
    return bytes;
  }
  async function pair() {
    ({token} = await post('pair', {code: service.issue()}));
    return post('poll');
  }
  return {bridges, pair, post};
}

test('preview is local and only paired clients can fetch a registered opaque image key', async t => {
  const {bridges, pair, post} = await fixture(t);
  await post('image', {}, 401);
  const {view, messages} = await pair();
  assert.equal(bridges.length, 0);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].preview, true);
  const [figure] = messages[0].figures;
  assert.equal(figure.syntax, preview);
  assert.equal(figure.label, '预览');
  assert.match(figure.key, /^[A-Za-z0-9_-]{32,}$/);
  const ref = {view, key: figure.key};
  await post('image', ref, 401, '');
  await post('image', {view, src: 'unlisted.png'}, 404);
  await post('image', {view, key: 'plot.png'}, 404);
  await post('image', {view, key: 'unlisted.png'}, 404);
  assert.deepEqual(await post('image', {...ref, src: 'unlisted.png'}), png('preview'));
  await post('logout');
  await post('image', ref, 401);
});

test('reset rejects a stale view and forgets its image keys', async t => {
  const {post, pair} = await fixture(t);
  const {view, messages} = await pair();
  const {key} = messages[0].figures[0];
  await post('new', {view});
  const fresh = await post('poll');
  assert.notEqual(fresh.view, view);
  assert.deepEqual(fresh.messages, []);
  await post('image', {view, key}, 409);
  await post('image', {view: fresh.view, key}, 404);
});

test('current and older history images use the selected thread cwd, with fresh keys on return', async t => {
  const {post, pair} = await fixture(t);
  const temporary = await pair();
  const original = temporary.messages[0].figures[0].key;
  const {view, current, messages} = await post('open', {view: temporary.view, id: 'test-thread'});
  await post('image', {view, key: original}, 404);
  const key = messages[0].figures[0].key;
  assert.deepEqual(await post('image', {view, key}), png('history'));
  const older = await post('earlier', {view, cursor: current.nextCursor});
  const earlierKey = older.messages[0].figures[0].key;
  assert.deepEqual(await post('image', {view, key: earlierKey}), png('older'));
  const back = await post('open', {view, id: null});
  await post('image', {view: back.view, key: earlierKey}, 404);
  const restored = back.messages[0].figures[0].key;
  assert.notEqual(restored, original);
  assert.deepEqual(await post('image', {view: back.view, key: restored}), png('preview'));
});

test('only finalized assistant replies register local images, excluding remote or unsupported links', async t => {
  const {bridges, post, pair} = await fixture(t);
  const {view} = await pair();
  const text = '![用户](unlisted.png)';
  await post('send', {view, text, id: 'test-image-001'});
  const [bridge] = bridges;
  assert.deepEqual(bridge.sent, [text]);
  const reply = {type: 'message', id: 'stream', text: '![结果](plot.png)'};
  bridge.emit({...reply, final: false});
  const partial = await post('poll');
  assert.equal(partial.messages.find(m => m.type === 'user').figures, undefined);
  assert.equal(partial.messages.at(-1).figures, undefined);
  const excluded = '![外链](https://example.invalid/x.png) ![远程](//example.invalid/x.jpg) ' +
    '![本地协议](file:///mock.png) ![矢量](plot.svg)';
  bridge.emit({...reply, final: true, text: excluded + ' ' + reply.text});
  bridge.emit({type: 'done'});
  const final = (await post('poll')).messages.at(-1);
  assert.equal(final.figures.length, 1);
  assert.equal(final.figures[0].syntax, reply.text);
  assert.deepEqual(await post('image', {view, key: final.figures[0].key}), png('preview'));
});
