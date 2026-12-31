// Only an authenticated UI session can call these helpers. Never pass a client-supplied
// path or RPC method through to Codex. Reading history must not attach to a running turn.
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';

const sources = ['cli', 'vscode', 'appServer'];
const errors = {
  badRequest: '对话或分页参数无效，请刷新列表。',
  unavailable: '无法读取此对话，请刷新列表或检查 Codex 登录状态。',
  busy: '此对话仍在运行，请先在原设备上等待本轮结束，再刷新。',
  stale: '对话已更新，请刷新后确认最新内容再发送。',
  directory: '原目录不可用，或在个人主目录和指定项目之外，只能查看历史。',
};
export class HistoryError extends Error {
  constructor(code, message = errors[code]) {
    super(message || errors.unavailable);
    this.name = 'HistoryError';
    this.code = code;
  }
}
const fail = code => { throw new HistoryError(code); };
const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
const validCursor = cursor => cursor === null || (typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 16384);
const clean = value => typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim()
  : '';

// Some older editor sessions wrap the request and IDE context in one text part.
function requestText(value) {
  let text = clean(value);
  const marker = /^## My request for Codex:\s*/im.exec(text);
  if (marker) text = text.slice(marker.index + marker[0].length).trim();
  else if (/^#+\s*(?:Context from my IDE setup|Files mentioned by the user)\s*:/i.test(text)) return '';
  if (/^<(?:environment_context|ide_context|turn_aborted|permissions|user_instructions|agents_md|subagent_notification|system_reminder)(?:\s|>)/i.test(text)) return '';
  return text;
}

function visible(thread) {
  return thread?.ephemeral === false && !thread.parentThreadId &&
    validId(thread.id) && sources.includes(thread.source);
}
// Only publish the two display fields, never a full config or RPC response.
export function modelSettings(model, effort) {
  return {
    model: typeof model==='string' && /^[a-z0-9][a-z0-9._:/+@-]{0,127}$/i.test(model) ? model : null,
    effort: typeof effort==='string' && /^[a-z0-9][a-z0-9._-]{0,39}$/i.test(effort) ? effort : null,
  };
}
function header(thread) {
  const label = requestText(thread.name) || requestText(thread.preview);
  return {
    id: thread.id, title: label.replace(/\s+/g, ' ').slice(0, 120) || '未命名对话',
    updatedAt: thread.updatedAt, cwd: clean(thread.cwd), source: thread.source,
    ...modelSettings(thread.model, thread.reasoningEffort),
  };
}
async function call(rpc, method, params) {
  try { return await rpc(method, params); }
  catch { fail('unavailable'); } // Never forward raw app-server errors or metadata.
}
function page(result) {
  if (!Array.isArray(result?.data) || !validCursor(result.nextCursor ?? null)) fail('unavailable');
  return result;
}
function entries(rpc, filter) {
  return call(rpc, 'thread/list', {
    currentAccountOnly: true, sourceKinds: [...sources], archived: false,
    modelProviders: [], sortKey: 'updated_at', sortDirection: 'desc', ...filter,
  }).then(page);
}
export async function listThreads(rpc, {query = '', cursor = null} = {}) {
  if (typeof query !== 'string' || query.length > 240 || !validCursor(cursor)) fail('badRequest');
  const result = await entries(rpc, {
    limit: 25, cursor, ...(query.trim() ? {searchTerm: query.trim()} : {}),
  });
  return {threads: result.data.filter(visible).map(header), nextCursor: result.nextCursor ?? null};
}

async function authorize(rpc, id) {
  if (!validId(id)) fail('badRequest');
  // A thread/read by ID alone does not apply thread/list's account filter.
  const indexed = (await entries(rpc, {includedThreadIds: [id], limit: 1})).data
    .find(row => row.id === id && visible(row));
  if (!indexed) fail('unavailable');
  const result = await call(rpc, 'thread/read', {threadId: id, includeTurns: false});
  const thread = result?.thread;
  if (!visible(thread) || thread.id !== id || !thread.cwd || clean(thread.cwd) !== thread.cwd) fail('unavailable');
  return {thread, indexed};
}
function turns(rpc, id, cursor = null, headersOnly = false) {
  return call(rpc, 'thread/turns/list', {
    threadId: id, cursor, sortDirection: 'desc',
    itemsView: headersOnly ? 'notLoaded' : 'summary', limit: headersOnly ? 1 : 12,
  }).then(page);
}
function freshness({thread, indexed}, newest) {
  if (newest && (!newest.id || !newest.status)) fail('unavailable');
  const latestTurnId = newest?.id ?? null;
  const active = [indexed, thread].some(t => t.status?.type === 'active') || newest?.status === 'inProgress';
  // updatedAt and itemsRevision may change when a client merely resumes a thread.
  const revision = createHash('sha256').update(JSON.stringify([
    thread.id, thread.cwd, latestTurnId, newest?.status ?? null,
  ])).digest('base64url');
  return {active, revision, latestTurnId};
}
function visibleMessages(turn) {
  const messages = [];
  for (const item of turn.items ?? []) {
    let text, type;
    if (item.type === 'userMessage') {
      type = 'user';
      text = (item.content ?? []).filter(part => part.type === 'text')
        .map(part => requestText(part.text)).filter(Boolean).join('\n');
    } else if (item.type === 'agentMessage') {
      type = 'message';
      text = clean(item.text);
    } else continue;
    if (text) messages.push({id: 'h:' + turn.id + ':' + item.id, type, text, final: true,
      ...(type==='message'&&item.questions?.length?{questions:item.questions}:{})});
  }
  return messages;
}
export async function readThread(rpc, {id, cursor = null} = {}) {
  if (!validCursor(cursor)) fail('badRequest');
  const auth = await authorize(rpc, id);
  const result = await turns(rpc, id, cursor);
  const head = cursor === null ? result : await turns(rpc, id, null, true);
  return {
    thread: header(auth.thread),
    messages: [...result.data].reverse().flatMap(visibleMessages),
    nextCursor: result.nextCursor ?? null,
    ...freshness(auth, head.data[0]),
  };
}
export async function checkThread(rpc, id, revision, project=homedir()) {
  const auth = await authorize(rpc, id);
  const head = await turns(rpc, id, null, true);
  const state = freshness(auth, head.data[0]);
  if (state.active) fail('busy');
  if (revision !== state.revision) fail('stale');
  if ([auth.thread, auth.indexed].some(t => t.status?.type === 'systemError')) fail('unavailable');
  if (!isAbsolute(auth.thread.cwd)) fail('directory');
  try {
    const [home, root, cwd] = await Promise.all([realpath(homedir()), realpath(project), realpath(auth.thread.cwd)]);
    const allowed=[home,root].some(base=>{
      const path=relative(base,cwd);
      return !isAbsolute(path) && path!=='..' && !path.startsWith('..'+sep);
    });
    if (!allowed || !(await stat(cwd)).isDirectory())
      fail('directory');
    return {id, cwd};
  } catch { fail('directory'); }
}
