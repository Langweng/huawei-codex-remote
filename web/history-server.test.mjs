import assert from 'node:assert/strict';
import test from 'node:test';
import { HistoryError, listThreads, readThread } from './history.mjs';
import { createService } from './server.mjs';

const input = (view, id = 'mobile-001') => ({view, id, text: '继续这段测试对话'});
const message = (id, text) => ({type: 'message', id, text, final: true});

async function fixture(t, catalog) {
  const pages = new Map(['alpha', 'beta'].map(id => [id, {
    thread: {id, title: '历史 ' + id, cwd: '/mock/project', source: 'vscode'},
    messages: [message('h:' + id, '保留内容 ' + id)],
    revision: id + '-rev-1', latestTurnId: id + '-turn-1', active: false,
    nextCursor: id + '-older',
  }]));
  const bridges = [], lists = [], reads = [];
  const history = {
    list(params) {
      lists.push(params);
      return {threads: [pages.get('alpha').thread], nextCursor: 'more-threads'};
    },
    read(params) {
      reads.push(params);
      const {id, cursor} = params;
      const page = pages.get(id);
      if (!page) throw new HistoryError('unavailable');
      if (cursor) return {messages: [message('old:' + id, '较早的回复')], nextCursor: null};
      // A later simulated write must not mutate the server's previously read page.
      return structuredClone(page);
    },
  };
  const service = createService(emit => {
    const bridge = {
      emit, closed: false, sent: [], resumes: [],
      list: params => history.list(params),
      read: params => history.read(params),
      async resume(id, revision) {
        this.resumes.push({id, revision});
        if (pages.get(id)?.revision !== revision) throw new HistoryError('stale');
        return pages.get(id)?.resumeSettings;
      },
      send(text) { this.sent.push(text); },
      close() { this.closed = true; },
    };
    bridges.push(bridge);
    return bridge;
  }, 0, {catalog});
  const port = await service.start();
  t.after(() => service.close());
  assert.equal(service.server.address().address, '127.0.0.1');
  const origin = 'http://127.0.0.1:' + port;
  let token = '';

  async function post(action, data = {}, expected = 200) {
    const response = await fetch(origin + '/api/' + action, {
      method: 'POST', headers: {origin, 'content-type': 'application/json', 'x-session': token},
      body: JSON.stringify(data), signal: AbortSignal.timeout(4000),
    });
    const result = await response.json();
    assert.equal(response.status, expected, action + ' returned HTTP ' + response.status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return result;
  }
  async function pair() {
    ({token} = await post('pair', {code: service.issue()}));
    return post('poll');
  }
  async function idle() {
    let state = await post('poll');
    while (state.busy) state = await post('poll', {rev: state.rev});
    return state;
  }
  return {bridges, history, lists, reads, pages, post, pair, idle};
}

test('history exposes only model and effort metadata, handles missing fields and ignores helper models',async()=>{
  const row={id:'abc',ephemeral:false,source:'vscode',cwd:'/mock',model:'demo-3',reasoningEffort:'new-level',secret:'hidden'};
  const rpc=async method=>{
    if(method==='thread/list')return {data:[row]};
    if(method==='thread/read')return {thread:row};
    if(method==='thread/turns/list')return {data:[{id:'t',status:'completed',items:[{type:'collabAgentToolCall',model:'helper'}]}]};
    throw Error('unexpected call');
  };
  const {threads}=await listThreads(rpc,{});
  const read=await readThread(rpc,{id:'abc'});
  assert.deepEqual(threads,[read.thread]);
  assert.equal(read.thread.model,'demo-3');
  assert.equal(read.thread.effort,'new-level');
  assert.equal(JSON.stringify(read).includes('hidden'),false);
  delete row.reasoningEffort;
  row.model='bad\u202emodel';
  const blank=await readThread(rpc,{id:'abc'});
  assert.equal(blank.thread.model,null);
  assert.equal(blank.thread.effort,null);
});

test('delayed defaults, rerouting, restoration, new chats and stale settings stay isolated',async t=>{
  const pending=Promise.withResolvers();
  const {post,pair,bridges}=await fixture(t,{defaults:()=>pending.promise,close(){}});
  const {view,modelInfo}=await pair();
  assert.equal(modelInfo.loading,true);
  await post('send',input(view));
  const worker=bridges[0];
  worker.emit({type:'settings',model:'active-1',effort:'ultra',secret:'hidden'});
  pending.resolve({model:'base',effort:'medium',secret:'hidden'});
  worker.emit({type:'rerouted',model:'alternate'});
  worker.emit({type:'done'});
  const state=await post('poll');
  assert.deepEqual(state.modelInfo,{model:'active-1',effort:'ultra',loading:false,source:'session',routedTo:'alternate'});
  await post('send',input(view,'mobile-002'));
  assert.equal((await post('poll')).modelInfo.routedTo,null);
  worker.emit({type:'done'});
  await post('new',{view});
  worker.emit({type:'settings',model:'old',effort:'high'});
  const fresh=await post('poll');
  assert.deepEqual(fresh.modelInfo,{model:'base',effort:'medium',loading:false,source:'default',routedTo:null});
  assert.ok(!JSON.stringify(fresh).includes('hidden'));
});

test('saved settings follow successful resume and never inherit a temporary setting',async t=>{
  const {post,pair,bridges,pages}=await fixture(t);
  const {view}=await pair();
  await post('send',input(view));
  bridges[0].emit({type:'settings',model:'tmp',effort:'medium'});
  bridges[0].emit({type:'done'});
  Object.assign(pages.get('alpha').thread,{model:'saved',effort:'low'});
  const first=await post('open',{view,id:'alpha'});
  assert.equal(first.modelInfo.source,'history');
  assert.equal(first.modelInfo.model,'saved');
  const second=await post('open',{view:first.view,id:'beta'});
  assert.equal(second.modelInfo.model,null);
  assert.equal(second.modelInfo.effort,null);
  const back=await post('open',{view:second.view,id:null});
  assert.equal(back.modelInfo.model,'tmp');
  const reopened=await post('open',{view:back.view,id:'alpha'});
  pages.get('alpha').resumeSettings={model:'resumed',effort:'high'};
  await post('send',input(reopened.view,'mobile-002'));
  const after=await post('poll');
  assert.deepEqual(after.modelInfo,{source:'session',model:'resumed',effort:'high',routedTo:null,loading:false});
});

test('only idle history prompts after the latest user input are answerable in the current view',async t=>{
  const {pages,post,pair,bridges}=await fixture(t);
  const ask=id=>({...message(id,'选择指标'),questions:[{title:'选择指标',options:['Loss','EPE']}]});
  pages.get('alpha').messages.push(ask('old'),{id:'u1',type:'user',text:'已回答'},ask('new'));
  pages.get('beta').messages.push(ask('other'));
  pages.get('beta').active=true;
  const first=await post('open',{view:(await pair()).view,id:'alpha'});
  const visible=first.messages.filter(m=>m.prompt);
  assert.deepEqual(visible.map(m=>m.id),['new']);
  const reply={view:first.view,id:visible[0].prompt.id,answers:[{choice:1}],followup:true};
  const second=await post('open',{view:first.view,id:'beta'});
  assert.ok(!second.messages.some(m=>m.prompt));
  await post('reply',reply,409);
  assert.equal(bridges.length,1);
  const back=await post('open',{view:second.view,id:'alpha'});
  await post('reply',{...reply,view:back.view,id:back.messages.at(-1).prompt.id});
  assert.deepEqual(bridges.at(-1).resumes,[{id:'alpha',revision:'alpha-rev-1'}]);
  assert.deepEqual(bridges.at(-1).sent,['选择指标\nEPE']);
});

test('history requires a paired device and reads never resume a conversation', async t => {
  const {bridges, lists, reads, pages, post, pair} = await fixture(t);
  for (const action of ['threads', 'open', 'earlier']) {
    assert.deepEqual(await post(action, {id: 'alpha'}, 401), {});
  }
  assert.equal(bridges.length, 0);
  const {view} = await pair();
  const search = {query: '历史', cursor: 'list-offset'};
  assert.deepEqual(await post('threads', search), {
    threads: [pages.get('alpha').thread], nextCursor: 'more-threads',
  });
  assert.deepEqual(lists, [search]);
  const opened = await post('open', {view, id: 'alpha'});
  assert.notEqual(opened.view, view);
  assert.equal(opened.current.id, 'alpha');
  assert.deepEqual(opened.messages, pages.get('alpha').messages);
  const cursor = opened.current.nextCursor;
  await post('earlier', {view, cursor}, 409);
  await post('earlier', {view: opened.view}, 409);
  const older = await post('earlier', {view: opened.view, cursor, id: 'beta'});
  assert.deepEqual(older, {messages: [message('old:alpha', '较早的回复')], nextCursor: null});
  assert.deepEqual(reads, [{id: 'alpha'}, {id: 'alpha', cursor: 'alpha-older'}]);
  assert.deepEqual(await post('poll'), opened);
  assert.ok(bridges.every(b => !b.resumes.length && !b.sent.length));
  await post('logout');
  await post('threads', {}, 401);
  await post('earlier', {view: opened.view, cursor}, 401);
});

test('a delayed earlier page is discarded if the phone switches threads', async t => {
  const {history, post, pair} = await fixture(t);
  const alpha = await post('open', {view: (await pair()).view, id: 'alpha'});
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const read = history.read;
  history.read = async params => {
    if (params.cursor) {
      started.resolve();
      await release.promise;
    }
    return read(params);
  };
  const older = post('earlier', {view: alpha.view, cursor: alpha.current.nextCursor}, 409);
  await Promise.race([started.promise, older]);
  try {
    await post('open', {view: alpha.view, id: 'beta'});
  } finally {
    release.resolve();
  }
  assert.deepEqual(await older, {});
  assert.equal((await post('poll')).current.id, 'beta');
});

test('temporary conversation is parked, isolated, and restored with its original bridge', async t => {
  const {bridges, post, pair} = await fixture(t);
  const {view} = await pair();
  await post('send', input(view));
  const [temporary] = bridges;
  await post('open', {view, id: 'alpha'}, 409);
  temporary.emit(message('one', '临时回复'));
  temporary.emit({type: 'done'});
  const before = await post('poll');
  const alpha = await post('open', {view, id: 'alpha'});
  assert.equal(alpha.hasTemporary, true);
  temporary.emit(message('late', '迟到的回复'));
  temporary.emit({type: 'approval', id: 'late', command: 'pwd'});
  assert.deepEqual(await post('poll'), alpha);
  const beta = await post('open', {view: alpha.view, id: 'beta'});
  await post('send', input(alpha.view, 'mobile-002'), 409);
  await post('send', input(undefined, 'mobile-002'), 409);
  assert.deepEqual(await post('poll'), beta);
  const back = await post('open', {view: beta.view, id: null});
  assert.equal(back.current, null);
  assert.equal(back.hasTemporary, false);
  assert.deepEqual(back.messages, before.messages);
  assert.equal(temporary.closed, false);
  await post('send', input(beta.view, 'mobile-002'), 409);
  await post('send', input(back.view, 'mobile-002'));
  assert.equal(temporary.sent.length, 2);
});

test('an active thread is read-only and an external change requires a fresh open', async t => {
  const {bridges, post, pair, pages} = await fixture(t);
  const page = pages.get('alpha');
  page.active = true;
  const active = await post('open', {view: (await pair()).view, id: 'alpha'});
  await post('send', input(active.view), 409);
  assert.ok(bridges.every(b => !b.resumes.length));
  page.active = false;
  const saved = await post('open', {view: active.view, id: 'alpha'});
  page.revision = 'external-edit';
  await post('send', input(saved.view), 422);
  const failed = bridges.at(-1);
  assert.equal(failed.closed, true);
  assert.deepEqual(failed.sent, []);
  assert.equal((await post('poll')).current.stale, true);
  await post('send', input(saved.view), 409);
  const fresh = await post('open', {view: saved.view, id: 'alpha'});
  await post('send', input(fresh.view));
  assert.deepEqual(bridges.at(-1).resumes, [{id: 'alpha', revision: 'external-edit'}]);
});

test('saved turns resume from the last confirmed revision and mismatched latestTurnId blocks the next send', async t => {
  const {bridges, post, pair, pages, idle} = await fixture(t);
  const {view} = await post('open', {view: (await pair()).view, id: 'alpha'});
  await post('send', input(view));
  const first = bridges.at(-1);
  assert.deepEqual(first.resumes, [{id: 'alpha', revision: 'alpha-rev-1'}]);
  await post('send', input(view));
  assert.deepEqual(first.sent, [input(view).text]);
  await post('send', input(view, 'mobile-002'), 409);
  await post('open', {view, id: 'beta'}, 409);
  await post('new', {view}, 409);
  const page = pages.get('alpha');
  page.revision = 'alpha-rev-2';
  page.latestTurnId = 'alpha-turn-2';
  first.emit(message('response', '同步完成'));
  first.emit({type: 'done', turnId: 'alpha-turn-2'});
  const finished = await idle();
  assert.equal(finished.current.stale, false);
  assert.equal(first.closed, true);
  await post('send', input(view, 'mobile-002'));
  const second = bridges.at(-1);
  assert.notEqual(first, second);
  assert.deepEqual(second.resumes, [{id: 'alpha', revision: 'alpha-rev-2'}]);
  const running = await post('poll');
  assert.equal(running.busy, true);
  first.emit(message('late', '旧回复'));
  first.emit({type: 'approval', id: 'old', command: 'pwd'});
  first.emit({type: 'done'});
  assert.deepEqual(await post('poll'), running);
  page.revision = 'external-rev';
  page.latestTurnId = 'different-turn';
  second.emit({type: 'done', turnId: 'alpha-turn-3'});
  assert.equal((await idle()).current.stale, true);
  assert.equal(second.closed, true);
  await post('send', input(view, 'mobile-003'), 409);
});
