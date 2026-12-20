import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AssistantKind, DetectedHarness, HostInfo, JobDispatch, NativeEntry, NativeRequest,
  NativeResponse, NativeWriteLease, ProjectAccessMode, SessionSummary, SourceKind, WriteOwnership,
} from '@multiharness/protocol';
import type { AdapterTurnContext, AdapterTurnResult } from '../adapters/base.js';
import {
  checkExternalId, isNativeKind, listGemini, listGeminiProjects, locateNativeSession, NativeAgent,
} from '../adapters/nativeAgent.js';
import { detectFatalAgentOutputError } from './jobRunner.js';
import type { SqliteStore } from '../store/sqliteStore.js';
import { isProjectPath } from './assistant.js';
import { probeLocalCapabilities } from './capabilities.js';

interface LocalSessions {
  save: (session: SessionSummary) => void;
  running: (id: string) => boolean;
  start: (id: string, prompt: string, approved: boolean, accessMode?: ProjectAccessMode) => Promise<void>;
  abort: (id: string) => Promise<SessionSummary>;
}
function key(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function deduplicateRestartedReport(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return normalized;
  const headingRe = /^#{1,3}\s+\S[^\n]{2,80}$/gm;
  const matches = new Map<string, number[]>();
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(normalized)) !== null) {
    const label = match[0].trim();
    const list = matches.get(label) ?? [];
    list.push(match.index);
    matches.set(label, list);
  }
  const headingOrder = Array.from(matches.entries()).sort((a, b) => a[1][0] - b[1][0]);
  for (const [, positions] of headingOrder) {
    if (positions.length < 2) continue;
    const idx1 = positions[0];
    const idx2 = positions[positions.length - 1];
    if (idx2 - idx1 < 150) continue;
    const firstSlice = normalized.slice(idx1, idx2).trimEnd();
    const secondSlice = normalized.slice(idx2).trimStart();
    const lastLine = firstSlice.split('\n').filter((l) => l.trim().length > 0).at(-1)?.trim() ?? '';
    const looksTruncated =
      /^\|.*[^|]$/.test(lastLine) || !/[。！？.!?\])】》"'`|-]$/.test(lastLine);
    const firstHeadings = Array.from(firstSlice.matchAll(headingRe), (m) => m[0].trim());
    const secondHeadings = new Set(Array.from(secondSlice.matchAll(headingRe), (m) => m[0].trim()));
    const repeatedAdditional = firstHeadings.filter((h, i) => i > 0 && secondHeadings.has(h)).length;
    if (looksTruncated || (repeatedAdditional >= 1 && secondSlice.length >= firstSlice.length * 0.6)) {
      const preamble = normalized.slice(0, idx1).trim();
      return preamble ? `${preamble}\n\n${secondSlice}` : secondSlice;
    }
  }
  return normalized;
}

export function resolveSessionDirectory(dir?: string, root?: string): string {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('请选择目标电脑上真实存在的绝对项目目录。');
  }
  const resolved = fs.realpathSync.native(dir);
  if (root) {
    const relative = path.relative(fs.realpathSync.native(root), resolved);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('该项目超出目标设备允许的根目录。');
    }
  }
  return resolved;
}

export function allowedProjectDirs(directories: Iterable<string>, root?: string): string[] {
  const allowed = new Set<string>();
  for (const candidate of directories) {
    if (!isProjectPath(candidate, process.platform)) continue;
    // Don't automatically contact network shares from historical paths.
    if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(candidate)) continue;
    try {
      const dir = resolveSessionDirectory(candidate, root);
      if (!/^(?:multiharness-agent|mh-gemini-models|mh-agy-models)-[a-z0-9]{6}$/i.test(path.basename(dir))) allowed.add(dir);
    } catch {
      // Ignore stale, unreadable and out-of-root projects without revealing their paths.
    }
  }
  return [...allowed];
}

export interface NativeSessionsOptions {
  now?: () => number;
  excludedJobSessionIds?: () => Set<string>;
}

interface LeaseRecord {
  lease: NativeWriteLease;
  requireToken: boolean;
}

const DEFAULT_LEASE_TTL_MS = 30 * 60_000;

export class NativeSessions {
  private readonly open = new Map<string, NativeAgent>();
  private readonly transitions = new Set<string>();
  private readonly clients = new Set<NativeAgent>();
  private readonly discovered = new Map<string, { entry: NativeEntry; expires: number }>();
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly leaseEpochs = new Map<string, number>();
  private readonly unknownOwnership = new Set<string>();
  private readonly now: () => number;
  private closing = false;
  constructor(
    private host: HostInfo,
    private store: SqliteStore,
    private local: LocalSessions,
    private root?: string,
    private readonly options: NativeSessionsOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
  }

  private harness(kind: unknown, write = false): DetectedHarness {
    const h = this.host.harnesses.find(h => h.kind === kind);
    if (!isNativeKind(kind) || !h?.acp || !h.binaryPath) throw new Error('该设备没有安装此 ACP 接口。');
    if (write && !h.available) throw new Error(h.note || '该设备的 Agent 尚未就绪。');
    return h;
  }

  private directory(raw?: string) {
    return resolveSessionDirectory(raw || this.host.nativeCwd, this.root);
  }

  // Releasing a dedicated process must still work if the project was moved
  // or deleted while the conversation was open.
  private releaseDirectory(input: NativeRequest) {
    const session = input.sessionId && this.store.getSession(input.sessionId);
    if (!session || session.cwd !== input.cwd) throw new Error('交还请求与已接管的项目不匹配。');
    return session.cwd;
  }

  private state(
    id: string,
    state: NonNullable<SessionSummary['native']>['state'],
    note?: string,
    extra?: { ownership?: WriteOwnership; leaseEpoch?: number },
  ) {
    const session = this.store.getSession(id)!;
    const prevNative = session.native;
    const updated: SessionSummary = {
      ...session,
      native: {
        ...prevNative,
        state,
        note,
        ...(extra?.ownership !== undefined ? { ownership: extra.ownership } : {}),
        ...(extra?.leaseEpoch !== undefined ? { leaseEpoch: extra.leaseEpoch } : {}),
      },
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.local.save(updated);
    return updated;
  }

  private issueWriteLease(sessionId: string, externalSessionId?: string, tabId?: string): NativeWriteLease {
    const epoch = (this.leaseEpochs.get(sessionId) ?? 0) + 1;
    this.leaseEpochs.set(sessionId, epoch);
    const nowMs = this.now();
    const lease: NativeWriteLease = {
      sessionId,
      ...(externalSessionId ? { externalSessionId } : {}),
      tabId: tabId?.trim() || 'default',
      leaseToken: randomUUID(),
      leaseEpoch: epoch,
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + DEFAULT_LEASE_TTL_MS).toISOString(),
    };
    this.leases.set(sessionId, { lease, requireToken: Boolean(tabId?.trim()) });
    return { ...lease };
  }

  verifyWriteLease(sessionId: string, leaseToken?: string): void {
    const session = this.store.getSession(sessionId);
    if (!session?.native || session.native.state !== 'managed') {
      throw new Error('请先接管原生会话。');
    }
    if (session.native.ownership === 'unknown' || this.unknownOwnership.has(sessionId)) {
      throw new Error('原生会话写入归属未知，已阻止发送，请核对后重新接管。');
    }
    const record = this.leases.get(sessionId);
    if (record) {
      if (Date.parse(record.lease.expiresAt) <= this.now()) {
        throw new Error('原生写入租约已过期，请重新接管。');
      }
      if (leaseToken !== undefined) {
        if (leaseToken !== record.lease.leaseToken) {
          throw new Error('原生写入租约已失效（可能已被其他标签页接管），请刷新后重试。');
        }
      } else if (record.requireToken) {
        throw new Error('缺少原生写入租约令牌，请刷新后重试。');
      }
    } else if (leaseToken !== undefined) {
      throw new Error('未找到有效的原生写入租约。');
    }
  }

  private client(h: DetectedHarness, cwd: string, controlId?: string) {
    if (this.closing) throw new Error('服务正在退出。');
    const agent = new NativeAgent(h, cwd, () => {
      this.clients.delete(agent);
      if (controlId && this.open.get(controlId) === agent) {
        this.open.delete(controlId);
        if (!this.closing) this.state(controlId, 'readonly', '原生进程已退出，请确认历史后重新接管。');
      }
    });
    this.clients.add(agent);
    return agent;
  }

  private async dispose(agent: NativeAgent) {
    await agent.close();
    this.clients.delete(agent);
  }

  private async discover(input: NativeRequest, cwd: string, h: DetectedHarness): Promise<NativeResponse> {
    if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 4096)) {
      throw new Error('会话列表游标无效。');
    }
    let response: NativeResponse;
    if (h.kind === 'gemini') {
      if (input.action === 'projects') return { projectDirs: allowedProjectDirs(await listGeminiProjects(), this.root) };
      response = await listGemini(h, cwd);
    } else {
      const agent = this.client(h, cwd);
      try {
        await agent.initialize();
        if (input.action === 'projects') {
          const { directories, nextCursor } = await agent.listProjects(input.cursor);
          return { projectDirs: allowedProjectDirs(directories, this.root), nextCursor };
        }
        response = await agent.list(input.cursor);
      } finally {
        await this.dispose(agent);
      }
    }
    const excludedIds = this.options.excludedJobSessionIds?.();
    const accountScope = input.accountScope ?? 'default';
    const filteredEntries = (response.entries || [])
      .filter((entry) => !excludedIds?.has(entry.externalSessionId))
      .map((entry) => ({
        ...entry,
        ...(input.accountScope ? { accountScope: input.accountScope } : {}),
        ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
      }));
    const expires = this.now() + 15 * 60_000;
    for (const entry of filteredEntries) {
      const index = key(input.harness, accountScope, cwd, entry.externalSessionId);
      this.discovered.delete(index);
      this.discovered.set(index, { entry, expires });
      if (this.discovered.size > 2000) this.discovered.delete(this.discovered.keys().next().value!);
    }
    return { ...response, entries: filteredEntries };
  }

  // Restore only IDs this host discovered in this project or bound to a local
  // session. A caller cannot supply a foreign thread UUID to read arbitrary logs.
  private binding(input: NativeRequest, cwd: string) {
    const ext = input.externalSessionId;
    if (ext !== undefined) checkExternalId(ext);
    const session = input.sessionId
      ? this.store.getSession(input.sessionId)
      : ext ? this.store.findNative(this.host.hostId, input.harness, ext) : null;
    if (session) {
      if (!session.native || session.hostId !== this.host.hostId || session.harness !== input.harness ||
          session.cwd !== cwd || (ext && ext !== session.externalSessionId)) {
        throw new Error('会话、项目与目标设备不匹配。');
      }
      if (input.accountScope && session.accountScope && input.accountScope !== session.accountScope) {
        throw new Error('会话所属账号范围与当前请求不匹配。');
      }
      return { session, id: session.externalSessionId, title: session.title };
    }
    const accountScope = input.accountScope ?? 'default';
    const found = ext && !input.sessionId && this.discovered.get(key(input.harness, accountScope, cwd, ext));
    if (!found || found.expires < this.now() || !['preview', 'takeover', 'locate', 'observe_read'].includes(input.action)) {
      throw new Error('请在该主机的项目目录重新发现会话。');
    }
    return { session: null, id: ext, title: found.entry.title };
  }

  private async observeRead(
    h: DetectedHarness,
    cwd: string,
    session: SessionSummary | null,
    id?: string,
    cursorId?: string,
  ): Promise<NativeResponse> {
    const active = session && this.open.get(session.sessionId);
    if (active) return { session: session!, ...active.snapshot() };
    const current = session || undefined;
    if (!id) return { session: current, note: '原生客户端尚未创建会话。' };
    if (h.kind !== 'codex') {
      return { session: current, note: '该客户端未提供只读回放。接管后可继续对话。' };
    }
    const viewer = this.client(h, cwd);
    try {
      await viewer.initialize();
      const result = await viewer.readTranscript(id, cursorId);
      return { session: current, ...result };
    } finally {
      await this.dispose(viewer);
    }
  }

  private async preview(h: DetectedHarness, cwd: string, session: SessionSummary | null, id?: string): Promise<NativeResponse> {
    const active = session && this.open.get(session.sessionId);
    if (active) return { session: session!, ...active.snapshot() };
    const current = session || undefined;
    if (!id) return { session: current, note: '原生客户端尚未创建会话。' };
    if (h.kind !== 'codex') return { session: current, note: '该客户端未提供只读回放。接管后可继续对话。' };
    const viewer = this.client(h, cwd);
    try {
      await viewer.initialize();
      return { session: current, ...await viewer.preview(id) };
    } finally {
      await this.dispose(viewer);
    }
  }

  private register(
    kind: AssistantKind,
    cwd: string,
    title: string,
    externalId?: string,
    taskId?: string,
    id = 'acp_' + randomUUID(),
    accountScope?: string,
    sourceKind?: SourceKind,
  ) {
    const now = new Date(this.now()).toISOString();
    const address = { hostId: this.host.hostId, sessionId: id, harness: kind };
    const session: SessionSummary = {
      ...address,
      address,
      ...(sourceKind ? { sourceKind } : {}),
      ...(accountScope ? { accountScope } : {}),
      title: title.trim().slice(0, 90),
      native: { state: externalId ? 'readonly' : 'managed' },
      externalSessionId: externalId,
      cwd,
      taskId,
      createdAt: now,
      updatedAt: now,
      requireApprovalBeforeApply: true,
      status: 'idle',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };
    this.local.save(session);
    return session;
  }

  private async acquire(session: SessionSummary, h: DetectedHarness, signal?: AbortSignal) {
    const id = session.sessionId;
    const agent = this.client(h, session.cwd, id);
    try {
      await agent.initialize();
      signal?.throwIfAborted();
      await agent.acquire(session.externalSessionId, signal);
      if (!agent.alive || this.closing) throw new Error('原生客户端已断开。');
      this.open.set(id, agent);
      return agent;
    } catch (err) {
      await this.dispose(agent);
      const conflict = (err as { reason?: string })?.reason === 'thread_active_writer' ||
        (err instanceof Error && /already has an active writer|in use by another Codex client/i.test(err.message));
      if (conflict) {
        this.state(id, 'busy', '原生客户端正在使用此会话。请先在那里结束当前操作并交还会话。');
        return null;
      }
      if (!this.closing && session.externalSessionId) this.state(id, 'readonly', '接管失败，未发送消息。');
      throw err;
    }
  }

  private create(input: NativeRequest, cwd: string, approved = false, accessMode?: ProjectAccessMode) {
    const prompt = input.prompt?.trim();
    if (!prompt || prompt.length > 64_000 || !input.requestId || !/^[\w-]{1,128}$/.test(input.requestId)) {
      throw new Error('请提供有效请求 ID 和任务内容。');
    }
    const id = 'acp_' + key(this.host.hostId, approved ? 'job' : 'create', input.requestId).slice(0, 32);
    const fresh = this.store.claimNativeRequest(id, 'create', key(input.harness, cwd, prompt, input.sourceJobId));
    if (!fresh) {
      const existing = this.store.getSession(id);
      if (!existing) throw new Error('上次创建中断，请确认后重新提交。');
      return { session: existing, done: Promise.resolve() };
    }
    const session = this.register(input.harness, cwd, prompt, undefined, input.sourceJobId, id, input.accountScope, input.sourceKind);
    const done = this.local.start(id, prompt, approved, accessMode);
    return { session, done };
  }

  async handle(input: NativeRequest): Promise<NativeResponse> {
    if (this.closing || !input || input.hostId !== this.host.hostId || this.host.mode === 'hub-only') {
      throw new Error('原生会话目标设备不匹配。');
    }
    const { action } = input;
    if (action === 'probe_capabilities') {
      const capabilities = probeLocalCapabilities({
        hostId: this.host.hostId,
        harnesses: this.host.harnesses,
        accountScope: input.accountScope,
        harnessRemoteAgents: this.host.harnessRemoteAgents,
      });
      return { capabilities };
    }
    const h = this.harness(input.harness, action === 'create' || action === 'takeover');
    const cwd = action === 'release' ? this.releaseDirectory(input) : this.directory(input.cwd);
    if (action === 'projects' || action === 'list') return this.discover(input, cwd, h);
    if (action === 'create') {
      const { session } = this.create(input, cwd);
      return { session };
    }
    const binding = this.binding(input, cwd);
    if (action === 'locate') {
      const surface = input.sourceKind ?? `${h.kind}_desktop`;
      const active = binding.session && this.open.get(binding.session.sessionId);
      const locate = active
        ? active.locate(binding.id ?? '', surface, this.host.hostId)
        : locateNativeSession(h, cwd, binding.id ?? '', surface, this.host.hostId);
      return { session: binding.session || undefined, locate };
    }
    if (action === 'observe_read') {
      return this.observeRead(h, cwd, binding.session, binding.id, input.cursorId);
    }
    if (action === 'preview' || action === 'refresh') return this.preview(h, cwd, binding.session, binding.id);
    if (action !== 'release' && action !== 'takeover') throw new Error('不支持的原生会话操作。');
    if (!binding.session && action === 'release') throw new Error('只能交还已接管的会话。');
    const session = binding.session ?? this.register(
      input.harness,
      cwd,
      binding.title,
      binding.id,
      undefined,
      undefined,
      input.accountScope,
      input.sourceKind,
    );
    const { sessionId } = session;
    if (this.transitions.has(sessionId) || this.local.running(sessionId)) {
      throw new Error('请等待当前操作完成，或先停止正在运行的任务。');
    }
    this.transitions.add(sessionId);
    try {
      const agent = this.open.get(sessionId);
      if (action === 'release') {
        const hasPendingApproval = this.store
          .listApprovals()
          .some((a) => a.sessionId === sessionId && a.state === 'pending');
        if (hasPendingApproval) {
          throw new Error('存在待处理的审批请求，请先处理后再交还原生会话。');
        }
        if (agent) {
          this.state(sessionId, 'releasing', undefined, { ownership: 'handoff_pending' });
          try {
            await this.dispose(agent);
          } catch (err) {
            this.open.delete(sessionId);
            this.leases.delete(sessionId);
            this.unknownOwnership.add(sessionId);
            this.state(
              sessionId,
              'readonly',
              '交还原生写入权失败，当前写入归属未知，请核对原端后重新接管。',
              { ownership: 'unknown' },
            );
            throw err;
          }
          this.open.delete(sessionId);
        }
        this.leases.delete(sessionId);
        this.unknownOwnership.delete(sessionId);
        const released = this.state(
          sessionId,
          'readonly',
          '本端已释放会话，可在原生客户端中打开。',
          { ownership: 'native_client' },
        );
        const surface = input.sourceKind ?? released.sourceKind ?? `${h.kind}_desktop`;
        const locate = locateNativeSession(h, cwd, released.externalSessionId ?? '', surface, this.host.hostId);
        return { session: released, locate, lease: undefined };
      }
      if (agent) {
        this.unknownOwnership.delete(sessionId);
        const lease = this.issueWriteLease(sessionId, session.externalSessionId, input.tabId);
        const updated = this.state(sessionId, 'managed', session.native?.note, {
          ownership: 'platform',
          leaseEpoch: lease.leaseEpoch,
        });
        return { session: updated, lease, ...agent.snapshot() };
      }
      if (!session.externalSessionId) throw new Error('尚无原生记录，请新建会话。');
      const managed = await this.acquire(session, h);
      if (!managed) return { session: this.store.getSession(sessionId)! };
      this.unknownOwnership.delete(sessionId);
      const lease = this.issueWriteLease(sessionId, session.externalSessionId, input.tabId);
      const updated = this.state(sessionId, 'managed', undefined, {
        ownership: 'platform',
        leaseEpoch: lease.leaseEpoch,
      });
      return { session: updated, lease, ...managed.snapshot() };
    } finally {
      this.transitions.delete(sessionId);
    }
  }

  async runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult> {
    const session = this.store.getSession(ctx.sessionId)!;
    if (
      session.native?.state !== 'managed' ||
      session.native?.ownership === 'unknown' ||
      this.unknownOwnership.has(ctx.sessionId) ||
      this.transitions.has(ctx.sessionId) ||
      this.directory(session.cwd) !== session.cwd
    ) {
      throw new Error('请先接管原生会话。');
    }
    let agent = this.open.get(ctx.sessionId);
    if (!agent) {
      if (session.externalSessionId) throw new Error('本端已丢失写入权，请重新接管。');
      agent = await this.acquire(session, this.harness(session.harness, true), ctx.signal) ?? undefined;
      if (!agent) throw new Error('会话被其他客户端占用。');
      ctx.setExternalSessionId(agent.externalId!);
    }
    try {
      return await agent.prompt(ctx);
    } catch (err) {
      this.open.delete(ctx.sessionId);
      await this.dispose(agent);
      this.state(ctx.sessionId, 'readonly', '请核对原生历史后再接管，系统不会自动重发。');
      throw err;
    }
  }

  async runJob(dispatch: JobDispatch, signal: AbortSignal) {
    const { plan, id } = dispatch;
    if (plan.kind !== 'agent' || plan.mode !== 'native' || plan.hostId !== this.host.hostId || !plan.cwd) {
      throw new Error('原生任务参数无效。');
    }
    signal.throwIfAborted();
    const h = this.harness(plan.harness, true);
    const cwd = this.directory(plan.cwd);
    let session: SessionSummary;
    let done: Promise<void>;
    if (plan.externalSessionId) {
      checkExternalId(plan.externalSessionId);
      const existing = this.store.findNative(this.host.hostId, plan.harness, plan.externalSessionId);
      session = existing ?? this.register(
        plan.harness,
        cwd,
        plan.prompt.slice(0, 90),
        plan.externalSessionId,
        id,
      );
      if (this.local.running(session.sessionId)) {
        throw new Error('目标原生会话正在运行其他任务，请等待完成后重试。');
      }
      if (!this.open.has(session.sessionId)) {
        const managed = await this.acquire(session, h, signal);
        if (!managed) throw new Error('目标原生会话正被其他客户端占用，无法接续。');
        this.state(session.sessionId, 'managed', undefined, { ownership: 'platform' });
      }
      session = this.store.getSession(session.sessionId) ?? session;
      done = this.local.start(session.sessionId, plan.prompt, true, plan.accessMode);
    } else {
      const created = this.create({
        action: 'create', hostId: plan.hostId, harness: plan.harness, cwd: plan.cwd,
        requestId: id, prompt: plan.prompt, sourceJobId: id,
      }, cwd, true, plan.accessMode);
      session = created.session;
      done = created.done;
    }
    const abort = () => { void this.local.abort(session.sessionId); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      await done;
      const final = this.store.getSession(session.sessionId)!;
      if (final.status !== 'completed') throw new Error(final.lastMessagePreview || '原生任务未完成。');
      const rawOutput = this.open.get(session.sessionId)?.snapshot().messages
        ?.filter(m => m.role === 'assistant').map(m => m.text).join('\n').trim();
      const output = rawOutput ? deduplicateRestartedReport(rawOutput) : rawOutput;
      const fatal = output ? detectFatalAgentOutputError(output) : null;
      if (fatal) throw new Error(fatal);
      return { sessionId: session.sessionId, output: output || '原生会话已完成，请在会话中检查结果。' };
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async close() {
    this.closing = true;
    await Promise.allSettled([...this.clients].map(agent => this.dispose(agent)));
    this.open.clear();
    this.discovered.clear();
  }
}
