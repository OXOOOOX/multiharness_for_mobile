import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type {
  AssistantKind, DetectedHarness, LocateResult, NativeEntry, NativeMessage, NativeResponse,
} from '@multiharness/protocol';
import { AcpClient } from './acpClient.js';
import { localModelProfile } from './deepseek.js';
import { runStreamingJsonCli, type AdapterTurnContext, type AdapterTurnResult } from './base.js';

const resolveModule = createRequire(import.meta.url).resolve;
export const isNativeKind = (value: unknown): value is AssistantKind =>
  value === 'codex' || value === 'gemini' || value === 'deepseek' || value === 'antigravity';

export function supportsNative(h: DetectedHarness): boolean {
  if (!h.binaryPath || !isNativeKind(h.kind)) return false;
  if (h.kind === 'codex') {
    try { resolveModule('@agentclientprotocol/codex-acp'); } catch { return false; }
  }
  return true;
}

export function checkExternalId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(id)) {
    throw new Error('原生会话 ID 无效。');
  }
}

function agentEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(MULTIHARNESS_|HARNESS_REMOTE_|CODEX_THREAD_ID$|CODEX_INTERNAL_|INITIAL_AGENT_MODE$|CODEX_CONFIG$|CODEX_PATH$)/i.test(key)) delete env[key];
  }
  return env;
}

interface Launcher {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cleanup?: () => void;
  route?: string;
}

const codexMode = 'workspace-write';

// codex-acp selects an independent per-turn reviewer. A managed configuration
// can remove a preset and make the adapter fall back to automatic review.
export function checkCodexMode(result: {
  configOptions?: { id: string; currentValue?: unknown }[];
  modes?: { currentModeId?: unknown };
}) {
  const modes = [
    ...(result.configOptions ?? []).filter(o => o.id === 'mode').map(o => o.currentValue),
    ...(result.modes ? [result.modes.currentModeId] : []),
  ];
  if (!modes.length || modes.some(mode => mode !== codexMode)) {
    throw new Error('未确认 Codex 工作区模式和人工审批设置，已停止发送。');
  }
}

function launcher(h: DetectedHarness): Launcher {
  const env = agentEnv();
  const bin = h.binaryPath!;
  if (h.kind === 'codex') {
    // Keep the user's CLI and CODEX_HOME. The adapter supplies only ACP translation.
    env.CODEX_PATH = bin;
    env.INITIAL_AGENT_MODE = codexMode;
    env.CODEX_CONFIG = JSON.stringify({
      approval_policy: 'on-request', approvals_reviewer: 'user', sandbox_mode: codexMode,
    });
    return { bin: process.execPath, args: [resolveModule('@agentclientprotocol/codex-acp')], env };
  }
  if (h.kind === 'gemini') return { bin, args: ['--acp'], env };
  if (h.kind === 'antigravity') return { bin, args: ['acp'], env };
  // DSH's ACP plugin has its own model route. Bind it to the same loopback
  // provider as the desktop profile without modifying the user's settings.
  const profile = localModelProfile();
  if (profile) {
    const { file: patch, ...config } = profile;
    for (const key of Object.keys(env)) {
      if (/^(DEEPSEEK|OPENAI|ANTHROPIC|GOOGLE|GEMINI|CODEX)_.*(KEY|TOKEN)$/i.test(key)) delete env[key];
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-acp-'));
    const overlay = path.join(dir, 'local.yml');
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    try {
      fs.writeFileSync(overlay, JSON.stringify([
        { id: 'acp', config },
        ...['llm-deepseek', 'llm-deepseek-account', 'session-title-llm'].map(id => ({ id, disabled: true })),
      ]), { mode: 0o600 });
      return { bin, args: ['acp', '--patch', patch, '--patch', overlay], env, cleanup,
        route: JSON.stringify([config.provider, config.model]) };
    } catch (error) {
      cleanup();
      throw error;
    }
  } else if (!env.DEEPSEEK_API_KEY) {
    throw new Error('未配置 DeepSeek ACP。请检查 DSH_LOCAL_PATCH 或本地模型。');
  }
  return { bin, args: ['acp'], env };
}

export function parseGeminiList(text: string, cwd: string): NativeEntry[] {
  const entries: NativeEntry[] = [];
  for (const line of text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = line.match(/^\s*\d+[.)]\s+(.+?)\s+\[([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\]\s*$/i);
    if (match) entries.push({ cwd, externalSessionId: match[2], title: match[1].slice(0, 240) });
  }
  return entries;
}

const MAX_PROJECT_HINTS = 128;

// Gemini's list command is scoped to one cwd. Its project registry maps
// absolute directories to short slugs, so discovery needs no login or chat files.
export async function listGeminiProjects(home = process.env.GEMINI_CLI_HOME || os.homedir()): Promise<string[]> {
  const file = path.join(home, process.env.SANDBOX === 'sandbox-exec' ? '.cache' : '', '.gemini', 'projects.json');
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > 1_048_576) return [];
    const projects = JSON.parse(await fs.promises.readFile(file, 'utf8'))?.projects;
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return [];
    return Object.keys(projects).reverse()
      .filter(dir => path.isAbsolute(dir) && typeof projects[dir] === 'string' && /^[a-z0-9-]+$/.test(projects[dir]))
      .slice(0, MAX_PROJECT_HINTS);
  } catch {
    // Older installations may have no registry. Per-directory listing still works.
    return [];
  }
}

export async function listGemini(h: DetectedHarness, cwd: string): Promise<NativeResponse> {
  let text = '';
  const { exitCode } = await runStreamingJsonCli({
    binPath: h.binaryPath!, args: ['--list-sessions'], cwd, env: agentEnv(),
    signal: AbortSignal.timeout(25_000), stdinText: '',
    onLine: line => { if (text.length < 512_000) text += line + '\n'; },
  });
  if (exitCode !== 0) throw new Error('读取 Gemini 历史失败，请检查此设备的 Gemini CLI 登录状态。');
  const entries = parseGeminiList(text, cwd);
  return { entries, note: entries.length ? undefined : '未找到带完整 ID 的会话，请检查 Gemini 项目目录和登录状态。' };
}

// History is kept only for the selected conversation. Imported messages are not
// published as new events and are discarded with the dedicated ACP process.
class Transcript {
  private rows: NativeMessage[] = [];
  private length = 0;
  private clipped = false;
  reset() {
    this.rows = [];
    this.length = 0;
    this.clipped = false;
  }
  append(
    role: NativeMessage['role'],
    text: string,
    meta?: { messageId?: string; revision?: number; seq?: number; createdAt?: string },
  ) {
    if (!text || (role === 'user' && /^\s*<session_context>[\s\S]*<\/session_context>\s*$/.test(text))) return;
    if (meta?.messageId) {
      const existingIdx = this.rows.findIndex((row) => row.messageId === meta.messageId);
      if (existingIdx >= 0) {
        const existing = this.rows[existingIdx];
        if (
          meta.revision !== undefined &&
          (existing.revision === undefined || meta.revision > existing.revision)
        ) {
          this.length -= existing.text.length;
          this.rows[existingIdx] = {
            ...existing,
            role,
            text,
            revision: meta.revision,
            ...(meta.seq !== undefined ? { seq: meta.seq } : {}),
            ...(meta.createdAt ? { createdAt: meta.createdAt } : {}),
          };
          this.length += text.length;
          return;
        }
        if (existing.role === role && existing.revision === meta.revision) {
          existing.text += text;
          this.length += text.length;
          return;
        }
        return;
      }
    }

    const last = this.rows.at(-1);
    if (!meta?.messageId && !last?.messageId && last?.role === role) {
      last.text += text;
    } else {
      const row: NativeMessage = { role, text };
      if (meta?.messageId) row.messageId = meta.messageId;
      if (meta?.revision !== undefined) row.revision = meta.revision;
      if (meta?.seq !== undefined) row.seq = meta.seq;
      if (meta?.createdAt) row.createdAt = meta.createdAt;
      this.rows.push(row);
    }
    this.length += text.length;
    while (this.length > 256_000 || this.rows.length > 400) {
      this.clipped = true;
      if (this.rows.length === 1) {
        this.rows[0].text = this.rows[0].text.slice(-256_000);
        this.length = this.rows[0].text.length;
        break;
      }
      this.length -= this.rows.shift()!.text.length;
    }
  }
  snapshot(note?: string): NativeResponse {
    return {
      messages: this.rows.map(row => ({ ...row })),
      note: [note, this.clipped ? '只显示最近的消息。' : undefined].filter(Boolean).join(' ') || undefined,
    };
  }
}

export function locateNativeSession(
  harness: Pick<DetectedHarness, 'kind' | 'displayName'>,
  cwd: string,
  externalSessionId: string,
  surface: string,
  hostId = '',
): LocateResult {
  try {
    checkExternalId(externalSessionId);
  } catch {
    return {
      ok: false,
      method: 'unavailable',
      hostId,
      cwd,
      externalSessionId,
      surface,
      hint: '原生会话 ID 无效，无法定位。',
      copyText: '',
      error: '原生会话 ID 无效。',
    };
  }
  const copyText =
    harness.kind === 'codex'
      ? `codex resume ${externalSessionId}`
      : harness.kind === 'gemini'
        ? `gemini --resume ${externalSessionId}`
        : harness.kind === 'antigravity'
          ? `agy --conversation ${externalSessionId}`
          : `dsh --session-id ${externalSessionId}`;
  const isDesktop = surface.includes('desktop');
  return {
    ok: true,
    method: isDesktop ? 'deep_link' : 'cli_open',
    hostId,
    cwd,
    externalSessionId,
    surface,
    hint: `请在主机 ${hostId || 'local'} 的 ${harness.displayName} 中打开目录 ${cwd} 并恢复会话 ${externalSessionId}。`,
    copyText,
  };
}

export class NativeAgent {
  private client: AcpClient;
  private info: any;
  private id?: string;
  private acquired = false;
  private readonly route?: string;
  private turnEnd?: AbortController;
  private history = new Transcript();
  private note?: string;
  private turn?: AdapterTurnContext;
  private output = '';
  private terminated = false;
  private listChangeHandler?: (entries: NativeEntry[]) => void;
  private readGeneration = 0;

  constructor(private harness: DetectedHarness, private cwd: string, onDisconnect: () => void) {
    const { cleanup, route, ...command } = launcher(harness);
    this.route = route;
    this.client = new AcpClient({
      ...command, cwd,
      onUpdate: (id, update) => {
        if (id !== this.id) return;
        const kind = update.sessionUpdate;
        const content = update.content;
        const meta = {
          messageId: typeof update.messageId === 'string' ? update.messageId
            : typeof content?.messageId === 'string' ? content.messageId : undefined,
          revision: typeof update.revision === 'number' ? update.revision
            : typeof content?.revision === 'number' ? content.revision : undefined,
          seq: typeof update.seq === 'number' ? update.seq : undefined,
          createdAt: typeof update.createdAt === 'string' ? update.createdAt : undefined,
        };
        const hasMeta = Boolean(meta.messageId || meta.revision !== undefined || meta.seq !== undefined || meta.createdAt);
        if (kind === 'agent_message_chunk' && content?.type === 'text' && typeof content.text === 'string') {
          this.history.append('assistant', content.text, hasMeta ? meta : undefined);
          if (this.turn) {
            this.output += content.text;
            this.turn.emit({ type: 'chunk', role: 'assistant', text: content.text });
          }
        } else if (kind === 'user_message_chunk' && !this.turn && content?.type === 'text' && typeof content.text === 'string') {
          this.history.append('user', content.text, hasMeta ? meta : undefined);
        } else if (this.turn && kind === 'tool_call') {
          this.turn.emit({ type: 'tool_call', callId: String(update.toolCallId), toolName: String(update.title || update.kind || '工具'),
            argsPreview: JSON.stringify(update.rawInput ?? {}).slice(0, 400) });
        } else if (this.turn && kind === 'tool_call_update' && ['completed', 'failed'].includes(update.status)) {
          this.turn.emit({ type: 'tool_result', callId: String(update.toolCallId), toolName: String(update.title || '工具'),
            ok: update.status === 'completed', outputPreview: JSON.stringify(update.content ?? []).slice(0, 900) });
        }
      },
      onNotification: (method, params) => {
        if (method !== '_session/list/changes' || !this.listChangeHandler) return;
        const rawList = Array.isArray(params.sessions) ? params.sessions
          : Array.isArray(params.entries) ? params.entries : [];
        const entries: NativeEntry[] = [];
        for (const item of rawList) {
          if (typeof item?.cwd !== 'string' || !path.isAbsolute(item.cwd)) continue;
          if (path.relative(this.cwd, item.cwd) !== '') continue;
          try {
            checkExternalId(item.sessionId ?? item.externalSessionId);
          } catch {
            continue;
          }
          const extId = String(item.sessionId ?? item.externalSessionId);
          entries.push({
            cwd: this.cwd,
            externalSessionId: extId,
            title: String(item.title || extId).slice(0, 240),
            updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined,
          });
        }
        if (entries.length > 0) this.listChangeHandler(entries);
      },
      onPermission: async (id, request) => {
        if (id !== this.id || !this.turn || this.turn.signal.aborted) return { decision: 'deny' };
        return this.turn.requestApproval({ ...request, signal: this.turnEnd!.signal });
      },
      onExit: () => {
        this.turnEnd?.abort();
        cleanup?.();
        if (!this.terminated) onDisconnect();
      },
    });
  }

  get alive() { return this.client.alive && !this.terminated; }
  get externalId() { return this.id; }
  snapshot() { return this.history.snapshot(this.note); }

  async initialize() {
    this.info = await this.client.initialize();
  }

  private async page(cwd?: string, cursor?: string) {
    if (!this.info.agentCapabilities?.sessionCapabilities?.list) {
      throw new Error('该版本的 Agent 未提供 ACP 会话列表。');
    }
    const result = await this.client.request('session/list', { cwd, cursor });
    if (!Array.isArray(result?.sessions)) throw new Error('Agent 返回了无效的会话列表。');
    const nextCursor = typeof result.nextCursor === 'string' && result.nextCursor.length <= 4096
      ? result.nextCursor : undefined;
    return { sessions: result.sessions, nextCursor };
  }

  async listProjects(cursor?: string) {
    // ACP omits the cwd filter for a cross-project index. Only pass directory
    // hints to the host, never titles, IDs, or permission to open a session.
    const { sessions, nextCursor } = await this.page(undefined, cursor);
    const directories = new Set<string>();
    for (const item of sessions) {
      if (typeof item?.cwd === 'string' && path.isAbsolute(item.cwd)) directories.add(item.cwd);
      // Some agents return the entire history without pagination. Bound the
      // number of candidate directories the host must check per request.
      if (directories.size >= MAX_PROJECT_HINTS) break;
    }
    return { directories, nextCursor };
  }

  async list(cursor?: string): Promise<NativeResponse> {
    const { sessions, nextCursor } = await this.page(this.cwd, cursor);
    const entries: NativeEntry[] = [];
    for (const item of sessions) {
      if (typeof item?.cwd !== 'string' || !path.isAbsolute(item.cwd)) continue;
      // A Codex listing may include sibling worktrees. Never widen the selected project.
      if (path.relative(this.cwd, item.cwd) !== '') continue;
      checkExternalId(item.sessionId);
      entries.push({ cwd: this.cwd, externalSessionId: item.sessionId,
        title: String(item.title || item.sessionId).slice(0, 240),
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined });
    }
    return { entries, nextCursor };
  }

  async subscribeList(onChange: (entries: NativeEntry[]) => void): Promise<void> {
    this.listChangeHandler = onChange;
    await this.client.request('_session/list/subscribe', { cwd: this.cwd });
  }

  async unsubscribeList(): Promise<void> {
    this.listChangeHandler = undefined;
    if (!this.client.alive) return;
    await this.client.request('_session/list/unsubscribe', { cwd: this.cwd }).catch(() => {});
  }

  async readTranscript(id: string, cursorId?: string): Promise<{
    cursorId?: string;
    generation?: number;
    truncated?: boolean;
    messages: NativeMessage[];
    note?: string;
  }> {
    checkExternalId(id);
    if (this.harness.kind !== 'codex' || !this.info?._meta?.sessionRead?.supported) {
      return {
        generation: ++this.readGeneration,
        messages: [],
        note: '该客户端没有提供只读回放。接管时将尝试恢复会话。',
      };
    }
    if (!this.acquired) {
      this.history.reset();
      this.id = id;
    }
    const result = await this.client.request('_session/read', {
      sessionId: id,
      cwd: this.cwd,
      ...(cursorId ? { cursorId } : {}),
    });
    const generation = typeof result?.generation === 'number' ? result.generation : ++this.readGeneration;
    const nextCursorId = typeof result?.cursorId === 'string' ? result.cursorId : undefined;
    const truncated = typeof result?.truncated === 'boolean' ? result.truncated : undefined;

    if (Array.isArray(result?.messages)) {
      const messages: NativeMessage[] = [];
      for (const item of result.messages) {
        const role = item?.role === 'user' || item?.role === 'system' ? item.role : 'assistant';
        const text = typeof item?.text === 'string' ? item.text : '';
        if (!text) continue;
        messages.push({
          role,
          text,
          ...(typeof item.messageId === 'string' ? { messageId: item.messageId } : {}),
          ...(typeof item.revision === 'number' ? { revision: item.revision } : {}),
          ...(typeof item.seq === 'number' ? { seq: item.seq } : {}),
          ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
        });
      }
      return { cursorId: nextCursorId, generation, truncated, messages };
    }

    const snap = this.snapshot();
    return {
      cursorId: nextCursorId,
      generation,
      truncated,
      messages: snap.messages ?? [],
      note: snap.note,
    };
  }

  locate(externalSessionId: string, surface: string, hostId = ''): LocateResult {
    return locateNativeSession(this.harness, this.cwd, externalSessionId, surface, hostId);
  }

  async preview(id: string): Promise<NativeResponse> {
    if (this.harness.kind !== 'codex' || !this.info._meta?.sessionRead?.supported) {
      return { note: '该客户端没有提供只读回放。接管时将尝试恢复会话。' };
    }
    this.id = id;
    await this.client.request('_session/read', { sessionId: id, cwd: this.cwd });
    return this.snapshot();
  }

  async acquire(existingId?: string, signal?: AbortSignal) {
    const params = { cwd: this.cwd, mcpServers: [] };
    let result;
    if (!existingId) {
      result = await this.client.request('session/new', params, { signal });
      checkExternalId(result.sessionId);
      this.id = result.sessionId;
    } else {
      this.id = existingId;
      const caps = this.info.agentCapabilities;
      const method = caps?.loadSession ? 'session/load' : caps?.sessionCapabilities?.resume ? 'session/resume' : undefined;
      if (!method) throw new Error('Agent 不支持恢复此会话。');
      if (method === 'session/resume') this.note = '已恢复上下文，此 Agent 仅返回接管后的消息。';
      try {
        result = await this.client.request(method, { ...params, sessionId: existingId }, { signal });
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        const message = err instanceof Error ? err.message : String(err);
        if (this.harness.kind === 'antigravity' && (code === -32002 || /-32002\b/.test(message))) {
          throw new Error('agy acp 返回 -32002：无法直接接管 Antigravity Desktop / IDE 会话，仅支持接管 Antigravity CLI 原生会话（antigravity_cli 与 antigravity_desktop 严格隔离）。');
        }
        throw err;
      }
    }
    this.acquired = true;
    if (this.harness.kind === 'codex') checkCodexMode(result);
    if (this.route && result?.configOptions?.find((v: any) => v.id === 'model')?.currentValue !== this.route) {
      throw new Error('DeepSeek 会话与本地模型不匹配，已停止发送。');
    }
  }

  async prompt(ctx: AdapterTurnContext): Promise<AdapterTurnResult> {
    if (this.turn || !this.id || !this.alive) throw new Error('原生会话未就绪。');
    ctx.signal.throwIfAborted();
    this.turn = ctx;
    this.turnEnd = new AbortController();
    this.output = '';
    this.history.append('user', ctx.prompt);
    try {
      const result = await this.client.request('session/prompt', {
        sessionId: this.id, prompt: [{ type: 'text', text: ctx.prompt }],
      }, { signal: ctx.signal, timeoutMs: 0 });
      if (result?.stopReason !== 'end_turn') {
        throw new Error('原生会话未正常完成本轮任务：' + (result?.stopReason || '未返回结束状态'));
      }
      const usage = result?.usage;
      const promptTokens = Number.isSafeInteger(usage?.inputTokens) ? usage.inputTokens : 0;
      const completionTokens = Number.isSafeInteger(usage?.outputTokens) ? usage.outputTokens : 0;
      return { finalText: this.output.trim(), promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
    } finally {
      this.turn = undefined;
      this.turnEnd.abort();
      this.turnEnd = undefined;
    }
  }

  async close() {
    this.terminated = true;
    this.turnEnd?.abort();
    if (this.acquired && this.id && this.client.alive && this.info?.agentCapabilities?.sessionCapabilities?.close) {
      await this.client.request('session/close', { sessionId: this.id }, { timeoutMs: 3000 }).catch(() => {});
    }
    await this.client.close();
  }
}
