import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentAddress,
  CreateSessionInput,
  SessionEvent,
  SessionEventPayload,
  SessionStatus,
  SessionSummary,
  UsageRecord,
} from '@multiharness/protocol';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { SqliteStore } from '../store/sqliteStore.js';
import type { ApprovalGate } from './approvalGate.js';
import type { WorktreeManager } from './worktreeManager.js';

interface ActiveRun {
  abortController: AbortController;
  promise: Promise<void>;
}

export interface SessionManagerHooks {
  onSessionUpdate?: (session: SessionSummary) => void;
  onSessionEvent?: (event: SessionEvent) => void;
  onUsageRecorded?: (usage: UsageRecord) => void;
}

export class SessionManager {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly sessionQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly hostId: string,
    private readonly defaultCwd: string,
    private readonly store: SqliteStore,
    private readonly registry: AdapterRegistry,
    private readonly approvalGate: ApprovalGate,
    private readonly worktreeManager: WorktreeManager,
    private readonly hooks: SessionManagerHooks = {},
  ) {}

  getSession(sessionId: string): SessionSummary | null {
    return this.store.getSession(sessionId);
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
    const sessionId = `ses_${crypto.randomUUID().slice(0, 12)}`;
    const requestedCwd = path.resolve(input.cwd?.trim() || this.defaultCwd);
    const cwd = fs.existsSync(requestedCwd) ? requestedCwd : this.defaultCwd;

    let worktreePath: string | undefined;
    let branchName: string | undefined;
    if (input.useWorktree) {
      const wt = await this.worktreeManager.createWorktree(cwd, sessionId);
      if (wt) {
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
      }
    }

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
      remoteAgentId: input.remoteAgentId,
      address,
      title: input.title?.trim() || input.prompt.trim().slice(0, 48) || `${input.harness} session`,
      cwd,
      worktreePath,
      branchName,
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

  async sendPrompt(sessionId: string, prompt: string): Promise<SessionSummary> {
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.enqueueTurn(sessionId, prompt);
    return this.store.getSession(sessionId) ?? session;
  }

  async abortSession(sessionId: string): Promise<SessionSummary> {
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const active = this.activeRuns.get(sessionId);
    if (active) {
      active.abortController.abort();
    }
    const updated: SessionSummary = {
      ...session,
      status: 'aborted',
      updatedAt: new Date().toISOString(),
    };
    this.emitSession(updated);
    this.emitEvent(updated, { type: 'status', status: 'aborted', reason: 'User aborted session' });
    return updated;
  }

  async waitForIdle(sessionId: string): Promise<SessionSummary | null> {
    const queued = this.sessionQueues.get(sessionId);
    if (queued) {
      await queued.catch(() => {});
    }
    return this.store.getSession(sessionId);
  }

  private enqueueTurn(sessionId: string, prompt: string): void {
    const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(() => this.executeTurn(sessionId, prompt));
    this.sessionQueues.set(sessionId, next);
  }

  private async executeTurn(sessionId: string, prompt: string): Promise<void> {
    const initial = this.store.getSession(sessionId);
    if (!initial) return;

    const adapter = this.registry.get(initial.harness);
    const abortController = new AbortController();
    const runPromise = (async () => {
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

      this.emitEvent(initial, {
        type: 'chunk',
        role: 'system',
        text: `[Prompt] ${prompt}\n`,
      });
      updateStatus('running');

      const effectiveCwd = initial.worktreePath || initial.cwd;

      try {
        const result = await adapter.runTurn({
          sessionId,
          hostId: this.hostId,
          cwd: effectiveCwd,
          prompt,
          model: initial.model,
          remoteAgentId: initial.remoteAgentId,
          externalSessionId: initial.externalSessionId,
          useWorktree: false,
          requireApprovalBeforeApply: initial.requireApprovalBeforeApply,
          signal: abortController.signal,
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
          requestApproval: async (req) => {
            const cur = this.store.getSession(sessionId) ?? initial;
            const { approval, promise } = this.approvalGate.request({
              sessionId,
              address: cur.address,
              title: req.title,
              description: req.description,
              commandOrAction: req.commandOrAction,
              risk: req.risk,
              diffPreview: req.diffPreview,
              signal: abortController.signal,
            });
            updateStatus('awaiting_approval', req.title);
            this.emitEvent(cur, { type: 'approval_requested', approval });

            const decision = await promise;
            this.emitEvent(cur, {
              type: 'approval_resolved',
              approvalId: approval.id,
              decision: decision.decision,
              note: decision.note,
              resolvedBy: 'mobile-user',
            });
            updateStatus('running', `Approval ${decision.decision}`);
            return decision;
          },
        });

        const gitDiff = await this.worktreeManager.readDiff(effectiveCwd);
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
          status: abortController.signal.aborted ? 'aborted' : 'completed',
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
        const aborted = abortController.signal.aborted;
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
      } finally {
        this.activeRuns.delete(sessionId);
      }
    })();

    this.activeRuns.set(sessionId, { abortController, promise: runPromise });
    await runPromise;
  }

  async shutdown(): Promise<void> {
    for (const active of this.activeRuns.values()) {
      active.abortController.abort();
    }
    await Promise.allSettled(Array.from(this.activeRuns.values()).map((a) => a.promise));
  }
}
