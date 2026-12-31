// A bridge is used for one conversation or a read-only catalogue, never arbitrary RPC.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { checkThread, listThreads, readThread, HistoryError, modelSettings } from './history.mjs';
import { normalizeQuestions } from './questions.mjs';

const disconnected = 'Codex 进程中断。请检查服务器上的 Codex，下次发送会开始新对话。';
const limit = 16000;
const tail = s => s.length <= limit ? s : '…（保留最后一段输出）\n' + s.slice(-limit);

function safeError(err, fallback) {
  // Protocol errors can include raw responses and full configuration paths.
  const msg = String(err?.message ?? '');
  if (/model_not_found|model.*not supported/i.test(msg)) return '当前模型不可用，请检查服务器上的 Codex 版本和账号。';
  if (/unauthorized|401|authentication|login|sign in/i.test(msg)) return '登录已失效。请在服务器上检查 Codex 登录状态。';
  if (/usage limit|rate.?limit|quota|429/i.test(msg)) return '当前额度或请求频率受限，请稍后重试。';
  if (/connect|network|timeout|stream|ssl|tls|proxy/i.test(msg)) return '无法连接 Codex。请检查服务器的网络和代理设置。';
  return fallback;
}

export class CodexBridge {
  #child;
  #thread;
  #active;
  #closed = false;
  #connecting;
  #saved = false;
  #seq = 0;
  #requests = new Map();
  #approvals = new Map();
  #questions = new Map();

  constructor({ bin, cwd, env, emit, enableInput = true }) {
    this.enableInput = enableInput;
    this.bin = bin;
    this.cwd = cwd;
    this.env = env;
    this.emit = emit;
  }

  #write(packet) {
    if (!this.#child?.stdin.writable) throw new Error('closed');
    this.#child.stdin.write(JSON.stringify(packet) + '\n');
  }

  #rpc(method, params, timeout = 45000) {
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#requests.delete(id);
        reject(new Error('timeout'));
      }, timeout);
      this.#requests.set(id, { resolve, reject, timer });
      try {
        this.#write({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.#requests.delete(id);
        reject(err);
      }
    });
  }

  async #connect() {
    if (this.#closed) throw Error('closed');
    if (this.#connecting) return this.#connecting;
    if (this.#child) return;
    this.#connecting = this.#launch();
    try { await this.#connecting; }
    catch (err) { this.#reset(disconnected); throw err; }
    finally { this.#connecting = undefined; }
  }

  async #launch() {
    const child = this.#child = spawn(this.bin, ['app-server', '--listen', 'stdio://',
      ...(this.enableInput ? ['--enable', 'default_mode_request_user_input'] : [])], {
      cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const stop = () => {
      if (child === this.#child) this.#reset(disconnected);
    };
    child.on('error', stop);
    child.on('close', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', stop);
    lines.on('line', line => {
      if (child !== this.#child) return;
      try { this.#receive(JSON.parse(line)); } catch { stop(); }
    });
    await this.#rpc('initialize', {
      clientInfo: { name: 'codex_mobile_web', title: 'Codex Mobile Web', version: '1.0' },
      capabilities: { experimentalApi: false },
    });
    if (child !== this.#child) throw Error('closed');
    this.#write({ method: 'initialized' });
  }

  async defaults() {
    await this.#connect();
    const {config} = await this.#rpc('config/read', {
      cwd:this.cwd, includeLayers:false, excludeOrigins:true,
    }, 6000);
    return modelSettings(config.model, config.model_reasoning_effort);
  }

  async list(options) {
    await this.#connect();
    return listThreads(this.#rpc.bind(this), options);
  }

  async read(options) {
    await this.#connect();
    return readThread(this.#rpc.bind(this), options);
  }

  // Opening the picker or reading a page never resumes a thread. This runs only
  // on Send, in a fresh app-server, so another client's newer work is not lost.
  async resume(id, revision) {
    this.#saved = true;
    await this.#connect();
    const {cwd} = await checkThread(this.#rpc.bind(this), id, revision, this.cwd);
    let resumed;
    try {
      resumed = await this.#rpc('thread/resume', {
        threadId: id, excludeTurns: true, cwd, approvalPolicy: 'on-request',
        approvalsReviewer: 'user', sandbox: 'workspace-write',
      });
    } catch (err) {
      if (/active writer|thread.store conflict|already in use/i.test(err?.message || ''))
        throw new HistoryError('locked', '原客户端仍占用此对话。请在原端关闭该对话后刷新，或选择新建分支。');
      throw new HistoryError('unavailable','没有恢复原对话。请检查原客户端及模型配置，刷新后再试。');
    }
    if (this.#closed || !this.#child || resumed.thread?.id !== id || resumed.thread.ephemeral ||
        resumed.cwd !== cwd || resumed.thread.status?.type === 'active' ||
        !['workspaceWrite', 'readOnly'].includes(resumed.sandbox?.type) ||
        resumed.approvalPolicy !== 'on-request' || resumed.approvalsReviewer !== 'user') {
      throw new HistoryError('unavailable', '未能安全地恢复这条对话，请刷新后重试。');
    }
    // Recheck after acquiring the writer lock: an IDE could have completed a
    // turn between the first check and thread/resume.
    await checkThread(this.#rpc.bind(this), id, revision, this.cwd);
    this.#thread = id;
    return modelSettings(resumed.model, resumed.reasoningEffort);
  }

  async fork(id, revision) {
    await this.#connect();
    const {cwd}=await checkThread(this.#rpc.bind(this), id, revision, this.cwd);
    const result=await this.#rpc('thread/fork', {
      threadId: id, excludeTurns: true, ephemeral: false, cwd,
      approvalPolicy:'on-request', approvalsReviewer:'user', sandbox:'workspace-write',
    });
    if(!result.thread?.id || result.thread.id===id || result.thread.forkedFromId!==id ||
       result.thread.ephemeral || result.cwd!==cwd) throw new HistoryError('unavailable');
    return result.thread.id;
  }

  async #start() {
    if (this.#saved) throw Error('resume required');
    await this.#connect();
    const child = this.#child;
    const result = await this.#rpc('thread/start', {
      cwd: this.cwd, ephemeral: true, approvalPolicy: 'on-request',
      approvalsReviewer: 'user', sandbox: 'workspace-write',
    });
    if (child !== this.#child) return;
    if (!result.thread?.id || !result.thread.ephemeral || result.cwd!==this.cwd ||
        result.approvalPolicy!=='on-request' || result.approvalsReviewer!=='user' ||
        !['workspaceWrite', 'readOnly'].includes(result.sandbox?.type))
      throw new Error('unsupported sandbox');
    this.#thread = result.thread.id;
    this.emit({type:'settings', ...modelSettings(result.model, result.reasoningEffort)});
  }

  async send(text) {
    if (this.#closed || this.#active || typeof text !== 'string' || !text.trim()) throw new Error('当前无法发送。');
    const run = this.#active = { messages: new Map(), commands: new Map(), patches: new Map() };
    try {
      if (!this.#thread) {
        this.emit({ type: 'status', text: '正在连接 Codex' });
        await this.#start();
      }
      if (run !== this.#active) return;
      this.emit({ type: 'status', text: '正在处理' });
      const result = await this.#rpc('turn/start', {
        threadId: this.#thread, input: [{ type: 'text', text, text_elements: [] }],
      });
      if (run !== this.#active) return;
      if (!result.turn?.id || (run.id && result.turn.id !== run.id)) throw new Error('unexpected turn');
      run.id = result.turn.id;
    } catch (err) {
      if (run === this.#active) this.#reset(safeError(err, 'Codex 启动失败，请检查服务器上的 Codex 配置。'));
    }
  }

  async interrupt() {
    const run = this.#active;
    if (!run || run.stopping) return;
    run.stopping = true;
    if (!run.id) return this.#reset('已停止。');
    this.emit({ type: 'status', text: '正在停止' });
    run.timer = setTimeout(() => {
      if (this.#active === run) this.#reset('已停止，下次发送会开始新对话。');
    }, 15000);
    try {
      await this.#rpc('turn/interrupt', { threadId: this.#thread, turnId: run.id }, 12000);
    } catch {
      if (this.#active === run) this.#reset('已停止，下次发送会开始新对话。');
    }
  }

  async answer(id, allow) {
    if (!this.#approvals.has(id) || typeof allow !== 'boolean' || this.#active?.stopping)
      throw new Error('该审批已失效。');
    const rpcId = this.#approvals.get(id);
    try {
      this.#write({ id: rpcId, result: { decision: allow ? 'accept' : 'decline' } });
      this.#resolve(id);
    } catch {
      this.#reset(disconnected);
    }
  }

  reply(id, answers) {
    const run = this.#active, req = this.#questions.get(id);
    if (!req || !run || req.run !== run || run.stopping) throw Error('问题已失效');
    this.#write({id:req.rpcId, result:{answers}});
    this.#resolve(id);
  }

  async steer(text) {
    const run = this.#active;
    if (!run?.id || run.stopping) throw Error('本轮已结束');
    await this.#rpc('turn/steer', {threadId:this.#thread, expectedTurnId:run.id,
      input:[{type:'text',text,text_elements:[]}]}, 15000);
  }

  #resolve(id) {
    if ((this.#approvals.delete(id)||this.#questions.delete(id)) && !this.#closed)
      this.emit({type:'resolved',id});
  }

  #request(method, id, p) {
    const reply = result => this.#write({ id, result });
    if (method === 'item/tool/requestUserInput') {
      const run=this.#active;
      if (!run?.id || run.stopping || p.threadId!==this.#thread || p.turnId!==run.id)
        return reply({answers:{}});
      const questions=normalizeQuestions(p.questions);
      if (!questions) {
        this.emit({type:'notice',text:'无法安全显示这个问题，未提供回答。请勿在聊天中输入密码或密钥。'});
        return reply({answers:{}});
      }
      const token=randomUUID();
      this.#questions.set(token,{rpcId:id,run});
      this.emit({type:'question',id:token,blocking:!!p.isBlocking,questions});
      return;
    }
    if (method === 'item/permissions/requestApproval') return reply({ permissions: {}, scope: 'turn' });
    if (method === 'mcpServer/elicitation/request') return reply({ action: 'decline' });
    if (method === 'applyPatchApproval' || method === 'execCommandApproval') return reply({ decision: 'abort' });
    const file = method === 'item/fileChange/requestApproval';
    if (!file && method !== 'item/commandExecution/requestApproval')
      return this.#write({ id, error: { code: -32601, message: 'Unsupported request' } });
    const run = this.#active;
    if (!run?.id || run.stopping || p.threadId !== this.#thread || p.turnId !== run.id)
      return reply({ decision: 'decline' });

    let command, action;
    if (file) {
      action = '确认文件修改';
      const changes = run.patches.get(p.itemId);
      // Never grant standing write access to a directory or approve unseen changes.
      if (!p.grantRoot && changes?.length) command = changes.map(c =>
        [c.kind.type, c.path, c.kind.move_path, c.diff].filter(Boolean).join('\n')).join('\n\n');
    } else {
      command = p.command;
      action = p.kind === 'writeStdin' ? '向运行中的终端输入' : '确认执行命令';
      if (p.cwd) action += ' · ' + p.cwd;
      if (p.networkApprovalContext) action += ' · 网络访问 ' + p.networkApprovalContext.host;
    }
    if (!command || command.length > limit || /[\u202a-\u202e\u2066-\u2069]/u.test(command)) {
      this.emit({ type: 'status', text: '无法完整预览操作，已拒绝审批' });
      return reply({ decision: 'decline' });
    }
    const token = randomUUID();
    this.#approvals.set(token, id);
    this.emit({ type: 'approval', id: token, description: [action, p.reason].filter(Boolean).join('\n'), command });
  }

  #receive({ id, method, params: p = {}, result, error }) {
    if (id != null) {
      if (method) return this.#request(method, id, p);
      const req = this.#requests.get(id);
      if (!req) return;
      clearTimeout(req.timer);
      this.#requests.delete(id);
      return error ? req.reject(error) : req.resolve(result);
    }
    if (!this.#thread || p.threadId !== this.#thread) return;
    if (method === 'thread/closed') return this.#reset(disconnected);
    if (method === 'thread/settings/updated' && p.threadSettings) {
      const {model, effort} = p.threadSettings;
      this.emit({type:'settings', ...modelSettings(model, effort)});
      return;
    }
    if (method === 'serverRequest/resolved') {
      for (const [token, req] of this.#questions)
        if (req.rpcId === p.requestId) this.#resolve(token);
      for (const [token, rpcId] of this.#approvals)
        if (rpcId === p.requestId) this.#resolve(token);
      return;
    }
    const run = this.#active;
    if (!run) return;
    if (method === 'turn/started' && !run.id) run.id = p.turn.id;
    if (!run.id || (p.turnId ?? p.turn?.id) !== run.id) return;
    switch (method) {
      case 'model/rerouted':
        this.emit({type:'rerouted',model:p.toModel});
        break;
      case 'item/agentMessage/delta': {
        const text = (run.messages.get(p.itemId) ?? '') + p.delta;
        run.messages.set(p.itemId, text);
        this.emit({ type: 'message', id: p.itemId, text, final: false });
        break;
      }
      case 'item/commandExecution/outputDelta': {
        const cmd = run.commands.get(p.itemId);
        if (cmd) {
          cmd.output = tail(cmd.output + p.delta);
          this.emit({ ...cmd });
        }
        break;
      }
      case 'item/fileChange/patchUpdated':
        run.patches.set(p.itemId, p.changes);
        break;
      case 'item/started':
      case 'item/completed': {
        const item = p.item;
        const final = method === 'item/completed';
        if (item.type === 'agentMessage' && final) {
          run.messages.delete(item.id);
          this.emit({ type: 'message', id: item.id, text: item.text, final: true, questions:item.questions });
        } else if (item.type === 'commandExecution') {
          const cmd = { type: 'command', id: item.id, command: item.command.slice(0, limit),
            output: tail(item.aggregatedOutput ?? run.commands.get(item.id)?.output ?? ''), status: item.status };
          if (final) run.commands.delete(item.id);
          else run.commands.set(item.id, cmd);
          this.emit({ ...cmd });
        } else if (item.type === 'fileChange') {
          if (final) run.patches.delete(item.id);
          else run.patches.set(item.id, item.changes);
        }
        break;
      }
      case 'error':
        if (p.willRetry) this.emit({ type: 'status', text: '连接中断，正在重试' });
        else run.failure = safeError(p.error, '请求失败，请稍后重试。');
        break;
      case 'turn/completed':
        if (p.turn.status === 'interrupted') this.#done('已停止。');
        else if (p.turn.status === 'failed') this.#done(safeError(p.turn.error, run.failure || '请求失败，请稍后重试。'));
        else this.#done();
    }
  }

  #done(error) {
    const run = this.#active;
    if (!run) return;
    clearTimeout(run.timer);
    this.#active = null;
    for (const id of this.#approvals.keys()) this.#resolve(id);
    for (const id of this.#questions.keys()) this.#resolve(id);
    if (!this.#closed) this.emit({ type: 'done', error, turnId: run.id });
  }

  #reset(reason) {
    const child = this.#child;
    this.#child = this.#thread = null;
    if (child) {
      child.stdin.end();
      child.kill();
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 3000);
      timer.unref();
    }
    for (const req of this.#requests.values()) {
      clearTimeout(req.timer);
      req.reject(new Error('closed'));
    }
    this.#requests.clear();
    this.#done(reason);
  }

  close() {
    this.#closed = true;
    this.#reset();
  }
}
