import { execFile, type ChildProcess } from 'node:child_process';
import { spawnCliProcess } from './base.js';

type JsonObject = Record<string, any>;
type RpcId = number | string;

interface Options {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onUpdate: (sessionId: string, update: JsonObject) => void;
  onNotification?: (method: string, params: JsonObject) => void;
  onPermission: (sessionId: string, req: {
    title: string;
    description: string;
    commandOrAction: string;
    risk: 'high';
    diffPreview?: string;
  }) => Promise<{ decision: string }>;
  onExit?: () => void;
}

interface Pending {
  promptSession?: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

function object(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function rpcError(error: unknown): Error {
  if (!object(error)) return new Error('ACP 返回了无效错误。');
  const message = typeof error.message === 'string' ? error.message.slice(0, 2000) : 'ACP 请求失败。';
  return Object.assign(new Error(message), {
    code: error.code,
    reason: typeof error.data?.reason === 'string' ? error.data.reason : undefined,
  });
}

const cancelled = { outcome: 'cancelled' };
const MAX_LINE = 16 * 1024 * 1024;
const MAX_APPROVAL_TEXT = 16_384;
const MAX_APPROVAL_DIFF = 32_768;

/** One dedicated ACP v1 agent over JSON-RPC/stdio. All input, including prompts, stays on stdin. */
export class AcpClient {
  private readonly child: ChildProcess;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private readonly permissions = new Map<RpcId, Pending>();
  private nextId = 0;
  private closing = false;
  private buffer = '';

  constructor(private readonly options: Options) {
    const { bin, args, cwd, env } = options;
    const child = this.child = spawnCliProcess(bin, args, cwd, env, process.platform !== 'win32');
    this.exited = new Promise(resolve => {
      child.once('close', (code, signal) => {
        this.stop(new Error('ACP 进程已退出 (' + (signal ?? code) + ')。'), true);
        resolve();
        options.onExit?.();
      });
    });
    child.on('error', error => this.stop(error));
    child.stdin!.on('error', error => this.stop(error));
    child.stderr!.on('error', error => this.stop(error)).resume();
    child.stdout!.on('error', error => this.stop(error));
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.closing) return;
      try {
        this.buffer += chunk;
        let start = 0;
        for (;;) {
          const end = this.buffer.indexOf('\n', start);
          if ((end < 0 ? this.buffer.length : end) - start > MAX_LINE) throw new Error('ACP 消息过大。');
          if (end < 0) break;
          const line = this.buffer.slice(start, end).trim();
          start = end + 1;
          if (line) this.receive(JSON.parse(line));
          if (this.closing) return;
        }
        this.buffer = this.buffer.slice(start);
      } catch (error) {
        // Parser diagnostics can contain private transcript fragments.
        this.stop(error instanceof SyntaxError ? new Error('ACP 返回了无效的 JSON。') : error);
      }
    });
  }

  get alive(): boolean {
    return !this.closing && this.child.exitCode === null && this.child.signalCode === null;
  }

  async initialize(): Promise<any> {
    const init = await this.request('initialize', {
      protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'multiharness', title: 'MultiHarness', version: '0.1.0' },
    });
    if (init?.protocolVersion !== 1) {
      await this.close();
      throw new Error('Agent 不支持 ACP v1。');
    }
    return init;
  }

  request(
    method: string, params: JsonObject, options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<any> {
    const { signal, timeoutMs = method === 'session/prompt' ? 900_000 : 30_000 } = options;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (!this.alive) throw new Error('ACP 连接已关闭。');
      const promptSession = method === 'session/prompt' ? params.sessionId : undefined;
      if (promptSession && this.promptFor(promptSession)) throw new Error('该 ACP 会话正在执行任务。');
      const id = ++this.nextId;
      const abort = () => this.stop(signal?.reason ?? new Error('ACP 请求已取消。'));
      const timer = timeoutMs > 0
        ? setTimeout(() => this.stop(new Error('ACP 请求超时 (' + method + ')。')), timeoutMs)
        : undefined;
      const cleanup = () => {
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve, reject, promptSession, cleanup });
      try {
        this.write({ id, method, params });
      } catch (error) {
        this.stop(error);
      }
    });
  }

  notify(method: string, params: JsonObject): void {
    if (!this.alive) return;
    if (method === 'session/cancel') {
      const prompt = this.promptFor(params.sessionId);
      if (prompt) {
        this.cancelPermissions(prompt);
        prompt.promptSession = undefined;
      }
    }
    this.write({ method, params });
  }

  private write(frame: JsonObject): void {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  private promptFor(sessionId: unknown): Pending | undefined {
    if (typeof sessionId !== 'string' || !sessionId) return;
    return [...this.pending.values()].find(req => req.promptSession === sessionId);
  }

  private receive(frame: unknown): void {
    if (!object(frame) || frame.jsonrpc !== '2.0') throw new Error('无效的 ACP 消息。');
    const { method, params, id } = frame;
    if (typeof method === 'string') {
      if (id === undefined) {
        if (method === 'session/update' && typeof params?.sessionId === 'string' && object(params.update)) {
          this.options.onUpdate(params.sessionId, params.update);
        } else {
          this.options.onNotification?.(method, object(params) ? params : {});
        }
        return;
      }
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) throw new Error('无效的 ACP 请求标识。');
      if (method === 'session/request_permission') {
        if (this.permissions.has(id)) throw new Error('重复的 ACP 审批标识。');
        void this.permission(id, params).catch(error => this.stop(error));
      } else {
        this.write({ id, error: { code: -32601, message: 'Method not supported' } });
      }
      return;
    }

    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    req.cleanup();
    this.cancelPermissions(req);
    if ('error' in frame) req.reject(rpcError(frame.error));
    else if ('result' in frame) req.resolve(frame.result);
    else req.reject(new Error('无效的 ACP 响应。'));
  }

  private cancelPermissions(req: Pending): void {
    for (const [id, owner] of this.permissions) {
      if (owner !== req) continue;
      this.permissions.delete(id);
      if (this.child.stdin?.writable) this.write({ id, result: { outcome: cancelled } });
    }
  }

  private async permission(id: RpcId, params: JsonObject): Promise<void> {
    const prompt = this.promptFor(params?.sessionId);
    const tool = params?.toolCall;
    const options: JsonObject[] = Array.isArray(params?.options) ? params.options : [];
    if (!prompt || typeof tool?.toolCallId !== 'string' || !tool.toolCallId ||
        options.some(o => typeof o?.optionId !== 'string' || !o.optionId) ||
        new Set(options.map(o => o.optionId)).size !== options.length) {
      this.write({ id, result: { outcome: cancelled } });
      return;
    }

    // Never turn an approval for one operation into a persistent allow/deny rule.
    const allow = options.find(o => o.kind === 'allow_once');
    const deny = options.find(o => o.kind === 'reject_once');
    let choice = deny;
    if (allow) {
      this.permissions.set(id, prompt);
      const title = String(tool.title || tool.name || tool.toolCallId);
      const label = String(allow.name ?? allow.optionId);
      const input = typeof tool.rawInput === 'string' ? tool.rawInput : JSON.stringify(tool.rawInput);
      const diffs = Array.isArray(tool.content) ? tool.content.filter((part: JsonObject) => part?.type === 'diff') : [];
      const diffPreview = diffs.length ? JSON.stringify(diffs, null, 2) : undefined;
      // The agent would execute the whole operation, including any hidden suffix.
      // Stop the turn and return a cancelled outcome before opening an approval.
      if ([title, label, input].some(text => text && text.length > MAX_APPROVAL_TEXT) ||
          (diffPreview && diffPreview.length > MAX_APPROVAL_DIFF)) {
        this.stop(new Error('ACP 命令或文件差异过长，无法完整展示，已取消本次授权。请拆分操作后重试。'));
        return;
      }
      try {
        const answer = await this.options.onPermission(params.sessionId, {
          title,
          description: '仅授权本次操作 · ' + label,
          commandOrAction: input || title,
          risk: 'high',
          diffPreview,
        });
        if (answer.decision === 'approve' || answer.decision === 'approve_with_note') choice = allow;
      } catch {
        choice = undefined;
      }
      if (this.permissions.get(id) !== prompt) return;
      this.permissions.delete(id);
    }
    const outcome = choice ? { outcome: 'selected', optionId: choice.optionId } : cancelled;
    this.write({ id, result: { outcome } });
  }

  private stop(reason: unknown, exited = false): void {
    if (this.closing) return;
    this.closing = true;
    for (const req of this.pending.values()) {
      req.cleanup();
      req.reject(reason);
      if (!exited && req.promptSession && this.child.stdin?.writable) {
        this.write({ method: 'session/cancel', params: { sessionId: req.promptSession } });
      }
      this.cancelPermissions(req);
    }
    this.pending.clear();
    if (exited) return;
    // EOF gives the adapter time to close its App Server and release the native writer lock.
    this.child.stdin?.end();
    const term = setTimeout(() => this.terminate('SIGTERM'), 1500);
    const kill = setTimeout(() => this.terminate('SIGKILL'), 3000);
    void this.exited.then(() => { clearTimeout(term); clearTimeout(kill); });
  }

  private terminate(signal: NodeJS.Signals): void {
    const child = this.child;
    if (!child.pid) return;
    if (process.platform === 'win32') {
      if (child.exitCode !== null || child.signalCode !== null) return;
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
        if (error) child.kill();
      });
    } else {
      // The POSIX agent is the leader of its own process group.
      try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
    }
  }

  close(): Promise<void> {
    this.stop(new Error('ACP 连接已关闭。'));
    return this.exited;
  }
}
