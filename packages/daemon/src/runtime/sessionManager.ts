import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentAddress,
  CreateSessionInput,
  ForkSessionInput,
  HostInfo,
  ProjectAccessMode,
  RewindSessionInput,
  SessionEvent,
  SessionEventPayload,
  SessionStatus,
  SessionSummary,
  UpdateSessionInput,
  UsageRecord,
} from '@multiharness/protocol';
import type { AdapterTurnContext } from '../adapters/base.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { SqliteStore } from '../store/sqliteStore.js';
import type { ApprovalGate } from './approvalGate.js';
import type { WorktreeManager } from './worktreeManager.js';
import { BridgeSessions } from './bridgeSessions.js';
import { NativeSessions } from './nativeSessions.js';

interface TurnQueue {
  abortController: AbortController;
  promise: Promise<void>;
}

export interface SessionManagerHooks {
  onSessionUpdate?: (session: SessionSummary) => void;
  onSessionEvent?: (event: SessionEvent) => void;
  onSessionEventsReplaced?: (sessionId: string, events: SessionEvent[]) => void;
  onUsageRecorded?: (usage: UsageRecord) => void;
}

export function isCatastrophicCommand(commandOrAction: string): boolean {
  const text = commandOrAction.trim();
  if (!text) return false;
  return (
    /\brm\s+-[a-z]*r[a-z]*f?\s+(?:\/|~|\$home|\*|c:\\)/i.test(text) ||
    /\bremove-item\b[^\n;]*(?:-recurse\b)[^\n;]*(?:['"]?c:\\['"]?(?:\s|$)|\$env:userprofile\b|\$home\b)/i.test(text) ||
    /\b(?:mkfs|diskpart|bcdedit|shutdown|restart-computer|stop-computer)\b/i.test(text) ||
    /\bformat\s+[a-z]:/i.test(text) ||
    /\bdd\s+if=/i.test(text) ||
    /\breg\s+delete\s+hklm\b/i.test(text)
  );
}

function extractCommandFields(commandOrAction: string, fallbackCwd: string): { cmd: string; cwd: string } {
  try {
    const parsed = JSON.parse(commandOrAction) as { command?: unknown; cwd?: unknown };
    if (parsed && typeof parsed === 'object') {
      return {
        cmd: typeof parsed.command === 'string' ? parsed.command : commandOrAction,
        cwd: typeof parsed.cwd === 'string' && parsed.cwd.trim() ? parsed.cwd.trim() : fallbackCwd,
      };
    }
  } catch {
    // Plain command string.
  }
  return { cmd: commandOrAction, cwd: fallbackCwd };
}

export function isSafeReadOnlyCommand(
  title: string,
  commandOrAction: string,
  diffPreview?: string,
): boolean {
  if (diffPreview && diffPreview.trim().length > 0) return false;
  if (isCatastrophicCommand(commandOrAction)) return false;
  const { cmd } = extractCommandFields(commandOrAction, '');
  const combined = `${cmd}\n${title}`;
  if (isCatastrophicCommand(combined)) return false;
  // Reject write/mutation/install/download indicators.
  const mutationPattern =
    /(?:^|[^0-9.])>>?(?!&)|\b(?:out-file|set-content|add-content|clear-content|remove-item|new-item|copy-item|move-item|rename-item|set-itemproperty|new-itemproperty|remove-itemproperty|stop-process|start-process|invoke-webrequest|invoke-restmethod|iwr|irm|curl|wget)\b|(?<!\.)\b(?:rm|mv|cp|del|erase|mkdir|rmdir|rd|touch|chmod|chown|truncate|tee|dd)\b|\bmd\s+[^|\n;]+|\bgit\s+(?:commit|push|reset|clean|checkout|switch|merge|rebase|cherry-pick|add|apply|rm|mv|tag)\b|\b(?:pip|pip3|npm|pnpm|yarn)\s+(?:install|uninstall|update|publish)\b|urllib\.request|requests\.(?:post|put|patch|delete)|open\([^)]*['"][wax+]|write_text\s*\(|write_bytes\s*\(|\.unlink\s*\(|\.rmdir\s*\(|shutil\.(?:rmtree|copy|move)|os\.(?:remove|unlink|rename|replace|makedirs|mkdir)|zipfile\.ZipFile\([^)]*['"][wa]/i;
  // Allow PowerShell comparison operators like -> / -gt / -ge, angle-bracket placeholders like <HOME>, and safe stderr redirects 2>&1 / 2>$null.
  const sanitized = cmd
    .replace(/\b2>&1\b/g, '')
    .replace(/\b2>\s*\$null\b/gi, '')
    .replace(/->/g, '')
    .replace(/=>/g, '')
    .replace(/<[A-Z0-9_.-]+>/g, '');
  if (mutationPattern.test(sanitized)) return false;

  // Must match an explicit read-only inspection verb or read-only sqlite/python pattern.
  const readOnlyPattern =
    /\b(?:get-content|get-childitem|get-command|select-string|test-path|get-item|get-itemproperty|get-location|resolve-path|measure-object|format-list|format-table|select-object|where-object|sort-object|rg|ripgrep|findstr|type|dir|cat|ls|head|tail|wc|grep|find|stat|jq|pwd|whoami|get-date|sysctl)\b|\bgit\s+(?:--[a-z-]+(?:=\S+)?\s+)*(?:status|log|diff|show|branch|rev-parse|ls-files|config\s+--get|worktree\s+list)\b|\bsqlite3\b|mode=ro|query_only\s*=\s*on/i;
  return readOnlyPattern.test(cmd);
}

export function isWithinWorkspaceCommand(commandOrAction: string, sessionCwd: string): boolean {
  if (isCatastrophicCommand(commandOrAction)) return false;
  const { cmd, cwd } = extractCommandFields(commandOrAction, sessionCwd);
  const norm = (p: string) => {
    const win = /^[a-z]:[\\/]|^\\\\/i.test(p);
    const cleaned = (win ? p.replace(/\\/g, '/').toLowerCase() : p).replace(/\/+$/, '');
    return cleaned || '/';
  };
  const base = norm(sessionCwd);
  const target = norm(cwd);
  if (target !== base && !target.startsWith(`${base}/`)) return false;
  // Reject obvious out-of-workspace targets in the command body.
  if (/%temp%|%tmp%|\$env:temp|\$env:tmp|environ\[['"](?:temp|tmp)['"]\]|\.\.[\\/]\.\.|\/etc\/|[a-z]:\\windows\\/i.test(cmd)) {
    return false;
  }
  return true;
}

export class SessionManager {
  readonly native?: NativeSessions;
  readonly bridgeSessions?: BridgeSessions;
  private readonly sessionQueues = new Map<string, TurnQueue>();
  private readonly sessionAccessModes = new Map<string, ProjectAccessMode>();
  private readonly sessionReadOnlyGrants = new Set<string>();
  private closing = false;

  constructor(
    private readonly hostId: string,
    private readonly defaultCwd: string,
    private readonly store: SqliteStore,
    private readonly registry: AdapterRegistry,
    private readonly approvalGate: ApprovalGate,
    private readonly worktreeManager: WorktreeManager,
    private readonly hooks: SessionManagerHooks = {},
    nativeHost?: HostInfo,
    nativeRoot?: string,
  ) {
    if (nativeHost && nativeHost.mode !== 'hub-only') {
      this.bridgeSessions = new BridgeSessions(hostId, registry.getHarnessRemoteAdapter(), store, {
        closing: () => this.closing,
        save: s => this.emitSession(s),
        event: (s, payload) => this.emitEvent(s, payload),
      }, nativeRoot);
      this.native = new NativeSessions(nativeHost, store, {
        save: s => this.emitSession(s),
        running: id => this.sessionQueues.has(id),
        start: (id, prompt, approved, accessMode) => this.enqueueTurn(id, prompt, approved, accessMode),
        abort: id => this.abortSession(id),
      }, nativeRoot);
    }
    // CLI subprocesses and their pending approval promises cannot be reattached after restart.
    const interrupted = new Set<string>();
    for (const session of store.listSessions(-1)) {
      if (session.hostId !== hostId) continue;
      if (session.native) {
        session.native = { state: 'readonly', note: '执行端已重启，请核对历史后再接管。' };
        store.upsertSession(session);
      }
      if (session.status !== 'running' && session.status !== 'awaiting_approval') continue;
      const reason = '执行服务已重启，原会话中断，请确认执行结果后再试。';
      interrupted.add(session.sessionId);
      const failed: SessionSummary = {
        ...session,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        lastMessagePreview: reason,
      };
      store.upsertSession(failed);
      this.emitEvent(failed, { type: 'status', status: 'failed', reason });
    }
    approvalGate.expireOrphans(interrupted);
  }

  getSession(sessionId: string): SessionSummary | null {
    const session = this.store.getSession(sessionId);
    return session?.hostId === this.hostId ? session : null;
  }

  listLocalSessions(): SessionSummary[] {
    return this.store.listSessions().filter((s) => s.hostId === this.hostId);
  }

  private emitSession(session: SessionSummary): void {
    this.store.upsertSession(session);
    this.hooks.onSessionUpdate?.(session);
  }

  private emitEvent(
    session: SessionSummary,
    payload: SessionEventPayload,
  ): SessionEvent {
    const event: SessionEvent = {
      ...payload,
      id: `evt_${crypto.randomUUID().slice(0, 12)}`,
      sessionId: session.sessionId,
      address: session.address,
      ts: new Date().toISOString(),
    };
    this.store.appendEvent(event);
    this.hooks.onSessionEvent?.(event);
    return event;
  }

  async createSession(input: CreateSessionInput): Promise<SessionSummary> {
    if (this.closing) throw new Error('Daemon shutting down');
    if (input.hostId && input.hostId !== this.hostId) throw new Error('Session target host mismatch');
    if (!input.prompt?.trim()) throw new Error('请填写任务内容。');
    this.registry.get(input.harness);
    let remoteAgentId = input.remoteAgentId;
    if (input.harness === 'harness_remote') {
      const gateway = this.registry.getHarnessRemoteAdapter();
      if (!gateway.listCachedAgents().length) await gateway.detect();
      remoteAgentId ||= gateway.listCachedAgents()[0]?.id;
      if (!remoteAgentId) throw new Error('Harness Remote 中没有可用 Agent。');
      await gateway.checkAgent(remoteAgentId);
    }
    const sessionId = `ses_${crypto.randomUUID().slice(0, 12)}`;
    const rawCwd = path.resolve(input.cwd?.trim() || this.defaultCwd);
    const cwd = input.harness === 'harness_remote' && this.bridgeSessions ? this.bridgeSessions.directory(rawCwd) : rawCwd;
    this.checkDirectory(cwd);
    const worktree = input.useWorktree
      ? await this.worktreeManager.createWorktree(cwd, sessionId)
      : undefined;
    if (this.closing) throw new Error('Daemon shutting down');

    const now = new Date().toISOString();
    const address: AgentAddress = {
      hostId: this.hostId,
      harness: input.harness,
      sessionId,
    };

    const summary: SessionSummary = {
      sessionId,
      hostId: this.hostId,
      harness: input.harness,
      remoteAgentId,
      address,
      title: input.title?.trim() || input.prompt.trim().slice(0, 48) || `${input.harness} session`,
      cwd,
      worktreePath: worktree?.worktreePath,
      branchName: worktree?.branchName,
      model: input.model,
      status: 'idle',
      requireApprovalBeforeApply: Boolean(input.requireApprovalBeforeApply),
      taskId: input.taskId,
      role: input.role,
      lastMessagePreview: input.prompt.trim().slice(0, 140),
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      createdAt: now,
      updatedAt: now,
    };

    this.emitSession(summary);
    this.enqueueTurn(sessionId, input.prompt);
    return this.store.getSession(sessionId) ?? summary;
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    requestId?: string,
    leaseToken?: string,
  ): Promise<SessionSummary> {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (!prompt?.trim()) throw new Error('请填写任务内容。');
    if (session.native) {
      if (session.native.state !== 'managed') throw new Error('请先接管原生会话。');
      this.native?.verifyWriteLease(sessionId, leaseToken);
      if (prompt.length > 64_000) throw new Error('原生消息过长。');
      if (requestId !== undefined) {
        if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId)) throw new Error('无效请求 ID。');
        if (!this.store.claimNativeRequest(sessionId, 'send:' + requestId, crypto.createHash('sha256').update(prompt).digest('hex'))) {
          return session;
        }
      }
    }
    this.enqueueTurn(sessionId, prompt);
    return this.store.getSession(sessionId) ?? session;
  }

  async abortSession(sessionId: string): Promise<SessionSummary> {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.sessionQueues.get(sessionId)?.abortController.abort();
    const updated: SessionSummary = {
      ...session,
      status: 'aborted',
      updatedAt: new Date().toISOString(),
    };
    this.emitSession(updated);
    this.emitEvent(updated, { type: 'status', status: 'aborted', reason: 'User aborted session' });
    return updated;
  }

  updateSession(sessionId: string, input: UpdateSessionInput): SessionSummary {
    const session = this.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const next: SessionSummary = { ...session };
    if (input.title !== undefined) {
      const title = String(input.title).trim();
      if (!title || title.length > 160) throw new Error('会话标题需为 1–160 个字符。');
      next.title = title;
    }
    if (input.branchLabel !== undefined) {
      const label = String(input.branchLabel).trim();
      if (label.length > 60) throw new Error('分支标签不能超过 60 个字符。');
      next.branchLabel = label || undefined;
    }
    next.updatedAt = new Date().toISOString();
    this.emitSession(next);
    return next;
  }

  async forkSession(
    sessionId: string,
    input: ForkSessionInput = {},
  ): Promise<{ session: SessionSummary; events: SessionEvent[] }> {
    if (this.closing) throw new Error('Daemon shutting down');
    const source = this.getSession(sessionId);
    if (!source) throw new Error(`Session not found: ${sessionId}`);

    const sourceEvents = this.store.listSessionEvents(sessionId);
    let copiedSource = sourceEvents;
    if (input.upToEventId) {
      const idx = sourceEvents.findIndex((e) => e.id === input.upToEventId);
      if (idx < 0) throw new Error('未找到指定的分支点事件。');
      copiedSource = sourceEvents.slice(0, idx + 1);
    }

    const newSessionId = `ses_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const address: AgentAddress = {
      hostId: this.hostId,
      harness: source.harness,
      sessionId: newSessionId,
    };
    const branchLabel = input.branchLabel?.trim() || '分支';
    if (branchLabel.length > 60) throw new Error('分支标签不能超过 60 个字符。');

    // Never inherit externalSessionId or native lock so branching never mutates external threads.
    const created: SessionSummary = {
      sessionId: newSessionId,
      hostId: source.hostId,
      harness: source.harness,
      remoteAgentId: source.remoteAgentId,
      address,
      title: input.title?.trim() || `${source.title} · 分支`,
      cwd: source.cwd,
      worktreePath: source.worktreePath,
      branchName: source.branchName,
      model: source.model,
      status: 'idle',
      requireApprovalBeforeApply: source.requireApprovalBeforeApply,
      taskId: source.taskId,
      role: source.role,
      parentSessionId: source.sessionId,
      forkedFromEventId: copiedSource.at(-1)?.id,
      branchLabel,
      lastMessagePreview: source.lastMessagePreview,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      createdAt: now,
      updatedAt: now,
    };

    const clonedEvents: SessionEvent[] = copiedSource.map((ev) => ({
      ...ev,
      id: `evt_${crypto.randomUUID().slice(0, 12)}`,
      sessionId: newSessionId,
      address,
    }));
    clonedEvents.push({
      id: `evt_${crypto.randomUUID().slice(0, 12)}`,
      sessionId: newSessionId,
      address,
      ts: now,
      type: 'chunk',
      role: 'system',
      text: `[Branch] 分支自 ${source.title} (${source.sessionId})\n`,
    });

    this.store.replaceSessionEvents(newSessionId, clonedEvents);
    this.emitSession(created);
    this.hooks.onSessionEventsReplaced?.(newSessionId, clonedEvents);

    if (input.prompt?.trim()) {
      this.enqueueTurn(newSessionId, input.prompt.trim());
    }
    return {
      session: this.store.getSession(newSessionId) ?? created,
      events: this.store.listSessionEvents(newSessionId),
    };
  }

  async rewindSession(
    sessionId: string,
    input: RewindSessionInput = {},
  ): Promise<{ session: SessionSummary; events: SessionEvent[] }> {
    const session = this.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (
      this.sessionQueues.has(sessionId) ||
      session.status === 'running' ||
      session.status === 'awaiting_approval'
    ) {
      throw new Error('会话正在执行或等待审批，请先中止后再回退。');
    }
    if (session.native) {
      throw new Error('原生外部会话不支持直接回退原端历史，请使用「从此处分支」创建新分支。');
    }

    const events = this.store.listSessionEvents(sessionId);
    let kept: SessionEvent[];
    if (input.beforeEventId) {
      const idx = events.findIndex((e) => e.id === input.beforeEventId);
      if (idx < 0) throw new Error('未找到指定的回退起点事件。');
      kept = events.slice(0, idx);
    } else if (input.upToEventId) {
      const idx = events.findIndex((e) => e.id === input.upToEventId);
      if (idx < 0) throw new Error('未找到指定的回退目标事件。');
      kept = events.slice(0, idx + 1);
    } else {
      let lastPromptIdx = -1;
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev.type === 'chunk' && ev.role === 'system' && ev.text.startsWith('[Prompt] ')) {
          lastPromptIdx = i;
          break;
        }
      }
      if (lastPromptIdx < 0) throw new Error('没有可回退的对话轮次。');
      kept = events.slice(0, lastPromptIdx);
    }

    const lastChunk = [...kept].reverse().find((ev) => ev.type === 'chunk');
    const preview =
      lastChunk && lastChunk.type === 'chunk'
        ? lastChunk.text.replace(/^\[Prompt\]\s*/, '').slice(0, 140)
        : undefined;

    this.store.replaceSessionEvents(sessionId, kept);
    const updated: SessionSummary = {
      ...session,
      externalSessionId: undefined,
      status: 'idle',
      rewindCount: (session.rewindCount ?? 0) + 1,
      lastMessagePreview: preview,
      updatedAt: new Date().toISOString(),
    };
    this.emitSession(updated);
    this.hooks.onSessionEventsReplaced?.(sessionId, kept);

    if (input.prompt?.trim()) {
      this.enqueueTurn(sessionId, input.prompt.trim());
    }
    return {
      session: this.store.getSession(sessionId) ?? updated,
      events: this.store.listSessionEvents(sessionId),
    };
  }

  async waitForIdle(sessionId: string): Promise<SessionSummary | null> {
    const queued = this.sessionQueues.get(sessionId);
    await queued?.promise;
    return this.getSession(sessionId);
  }

  private checkDirectory(cwd: string): void {
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`主机 ${this.hostId} 上找不到工作目录：${cwd}`);
    }
  }

  grantSessionReadOnly(sessionId: string): void {
    this.sessionReadOnlyGrants.add(sessionId);
  }

  private enqueueTurn(
    sessionId: string,
    prompt: string,
    approved = false,
    accessMode?: ProjectAccessMode,
  ): Promise<void> {
    if (this.closing) throw new Error('Daemon shutting down');
    if (accessMode) {
      this.sessionAccessModes.set(sessionId, accessMode);
    }
    const previous = this.sessionQueues.get(sessionId);
    // One abort cancels the running turn and every prompt already queued behind it.
    const abortController = previous && !previous.abortController.signal.aborted
      ? previous.abortController
      : new AbortController();
    const promise = (previous?.promise ?? Promise.resolve()).then(async () => {
      if (!abortController.signal.aborted) {
        await this.executeTurn(sessionId, prompt, abortController.signal, approved);
      }
    });
    const queue = { abortController, promise };
    this.sessionQueues.set(sessionId, queue);
    const release = () => {
      if (this.sessionQueues.get(sessionId) === queue) {
        this.sessionQueues.delete(sessionId);
        this.sessionReadOnlyGrants.delete(sessionId);
      }
    };
    void promise.then(release, release);
    return promise;
  }

  private async executeTurn(sessionId: string, prompt: string, signal: AbortSignal, approved: boolean): Promise<void> {
    const initial = this.getSession(sessionId);
    if (!initial) return;

    const updateStatus = (status: SessionStatus, reason?: string) => {
      const cur = this.store.getSession(sessionId) ?? initial;
      const next: SessionSummary = {
        ...cur,
        status,
        updatedAt: new Date().toISOString(),
      };
      this.emitSession(next);
      this.emitEvent(next, { type: 'status', status, reason });
    };

    const effectiveCwd = initial.worktreePath || initial.cwd;

    const requestApproval: AdapterTurnContext['requestApproval'] = async (req) => {
      const cur = this.store.getSession(sessionId) ?? initial;
      const accessMode = this.sessionAccessModes.get(sessionId);
      if (approved && !isCatastrophicCommand(req.commandOrAction)) {
        const autoReason =
          accessMode === 'native_default'
            ? 'policy:native-default'
            : accessMode === 'workspace_write' && isWithinWorkspaceCommand(req.commandOrAction, effectiveCwd)
              ? 'policy:workspace-write'
              : (accessMode === 'readonly' ||
                  accessMode === 'approval_required' ||
                  this.sessionReadOnlyGrants.has(sessionId)) &&
                isSafeReadOnlyCommand(req.title, req.commandOrAction, req.diffPreview)
                ? 'policy:readonly-auto'
                : null;
        if (autoReason) {
          this.emitEvent(cur, {
            type: 'approval_resolved',
            approvalId: `auto_${crypto.randomUUID().slice(0, 8)}`,
            decision: 'approve',
            note: `已按策略自动放行（${autoReason}）`,
            resolvedBy: autoReason,
          });
          return { decision: 'approve', note: autoReason };
        }
      }
      const { approval, promise } = this.approvalGate.request({
        sessionId,
        address: cur.address,
        title: req.title,
        description: req.description,
        commandOrAction: req.commandOrAction,
        risk: req.risk,
        diffPreview: req.diffPreview,
        signal: req.signal ? AbortSignal.any([signal, req.signal]) : signal,
      });
      updateStatus('awaiting_approval', req.title);
      this.emitEvent(cur, { type: 'approval_requested', approval });

      const decision = await promise;
      this.emitEvent(cur, {
        type: 'approval_resolved',
        approvalId: approval.id,
        decision: decision.decision,
        note: decision.note,
        resolvedBy: this.store.getApproval(approval.id)?.resolvedBy ?? 'console-user',
      });
      updateStatus('running', `Approval ${decision.decision}`);
      return decision;
    };

    this.emitEvent(initial, {
      type: 'chunk',
      role: 'system',
      text: `[Prompt] ${prompt}\n`,
    });
    updateStatus('running');

    try {
      this.checkDirectory(effectiveCwd);
      const adapter = this.registry.get(initial.harness);
      if (!approved && initial.requireApprovalBeforeApply && ['codex', 'gemini', 'deepseek', 'antigravity', 'harness_remote'].includes(initial.harness)) {
        // Ask before the agent sees the prompt, even if its gateway also offers tool-level approvals.
        const decision = await requestApproval({
          title: `允许 ${adapter.displayName} 执行本轮任务？`,
          description: initial.native
            ? `原生会话 · ${this.hostId} · ${effectiveCwd}。本轮将保留在原生客户端，Agent 的权限请求将单独审批。`
            : initial.harness === 'harness_remote'
              ? `网关 ${initial.remoteAgentId} · ${this.hostId} · ${effectiveCwd}。网关发出的工具权限请求将单独审批。`
              : `主机 ${this.hostId} · ${effectiveCwd}。授权后 CLI 可在本轮内使用其已有权限，工具操作不会逐项确认。`,
          commandOrAction: prompt,
          risk: 'high',
        });
        if (decision.decision === 'deny') throw new Error('已拒绝执行本轮任务。');
      }
      signal.throwIfAborted();
      if (initial.harness === 'harness_remote' && this.bridgeSessions &&
          path.relative(effectiveCwd, this.bridgeSessions.directory(effectiveCwd))) {
        throw new Error('网关项目目录已变更，请刷新后重试。');
      }
      // Never include pre-existing edits in the diff handed to another session.
      const canCaptureDiff = initial.worktreePath || await this.worktreeManager.isClean(effectiveCwd);
      signal.throwIfAborted();
      const runtime = initial.native ? this.native : adapter;
      if (!runtime) throw new Error('本机未启用原生会话。');
      const result = await runtime.runTurn({
        sessionId,
        hostId: this.hostId,
        cwd: effectiveCwd,
        prompt,
        model: initial.model,
        remoteAgentId: initial.remoteAgentId,
        externalSessionId: initial.externalSessionId,
        useWorktree: false,
        requireApprovalBeforeApply: initial.requireApprovalBeforeApply,
        signal,
        setExternalSessionId: (externalId) => {
          const cur = this.store.getSession(sessionId);
          if (!cur) return;
          this.emitSession({
            ...cur,
            externalSessionId: externalId,
            updatedAt: new Date().toISOString(),
          });
        },
        emit: (payload) => {
          const cur = this.store.getSession(sessionId) ?? initial;
          if (payload.type === 'diff') {
            this.emitSession({
              ...cur,
              latestDiff: payload.patch,
              updatedAt: new Date().toISOString(),
            });
          } else if (payload.type === 'chunk' && payload.role === 'assistant') {
            const preview = payload.text.trim().slice(0, 140);
            if (preview) {
              this.emitSession({
                ...cur,
                lastMessagePreview: preview,
                updatedAt: new Date().toISOString(),
              });
            }
          }
          this.emitEvent(cur, payload);
        },
        requestApproval,
      });

      const gitDiff = canCaptureDiff ? await this.worktreeManager.readDiff(effectiveCwd) : null;
      const latest = this.store.getSession(sessionId) ?? initial;
      if (gitDiff && gitDiff !== latest.latestDiff) {
        this.emitEvent(latest, {
          type: 'diff',
          summary: 'Git 工作区变更',
          patch: gitDiff,
        });
      }

      const usage: UsageRecord = {
        id: `usg_${crypto.randomUUID().slice(0, 12)}`,
        sessionId,
        hostId: this.hostId,
        harness: latest.harness,
        model: latest.model,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        totalTokens: result.totalTokens,
        createdAt: new Date().toISOString(),
      };
      if (usage.totalTokens > 0) {
        this.store.recordUsage(usage);
        this.emitEvent(latest, { type: 'usage', usage });
        this.hooks.onUsageRecorded?.(usage);
      }

      const finished: SessionSummary = {
        ...latest,
        status: signal.aborted ? 'aborted' : 'completed',
        latestDiff: gitDiff ?? latest.latestDiff,
        lastMessagePreview:
          result.finalText.split(/\r?\n/).filter(Boolean).pop()?.slice(0, 140) ||
          latest.lastMessagePreview,
        promptTokens: latest.promptTokens + result.promptTokens,
        completionTokens: latest.completionTokens + result.completionTokens,
        totalTokens: latest.totalTokens + result.totalTokens,
        updatedAt: new Date().toISOString(),
      };
      this.emitSession(finished);
      this.emitEvent(finished, { type: 'status', status: finished.status });
    } catch (err) {
      const cur = this.store.getSession(sessionId) ?? initial;
      const aborted = signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      const status: SessionStatus = aborted ? 'aborted' : 'failed';
      if (!aborted) {
        this.emitEvent(cur, { type: 'error', message });
      }
      const failed: SessionSummary = {
        ...cur,
        status,
        lastMessagePreview: message.slice(0, 140),
        updatedAt: new Date().toISOString(),
      };
      this.emitSession(failed);
      this.emitEvent(failed, { type: 'status', status, reason: message });
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const queues = Array.from(this.sessionQueues.values());
    for (const queue of queues) queue.abortController.abort();
    await this.native?.close();
    await Promise.allSettled(queues.map((queue) => queue.promise));
  }
}
