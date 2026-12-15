import crypto from 'node:crypto';
import type {
  AgentAddress,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalRisk,
  ResolveApprovalInput,
} from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';

interface PendingEntry {
  request: ApprovalRequest;
  resolve: (result: { decision: ApprovalDecision; note?: string }) => void;
  reject: (err: Error) => void;
}

export class ApprovalGate {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<(approval: ApprovalRequest) => void>();

  constructor(private readonly store: SqliteStore) {}

  onApprovalUpdate(listener: (approval: ApprovalRequest) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(approval: ApprovalRequest): void {
    this.store.upsertApproval(approval);
    for (const listener of this.listeners) {
      listener(approval);
    }
  }

  request(input: {
    sessionId: string;
    address: AgentAddress;
    title: string;
    description: string;
    commandOrAction: string;
    risk: ApprovalRisk;
    diffPreview?: string;
    signal?: AbortSignal;
    planDigest?: string;
    planVersion?: number;
    expiresAt?: string;
    scopeKind?: ApprovalRequest['scopeKind'];
    targetCommit?: string;
    targetWorktreeInstance?: string;
    visibilityNotice?: string;
    boundMeta?: Record<string, string>;
  }): { approval: ApprovalRequest; promise: Promise<{ decision: ApprovalDecision; note?: string }> } {
    input.signal?.throwIfAborted();
    if (input.sessionId !== input.address.sessionId) {
      throw new Error('Approval session address mismatch');
    }
    if (input.expiresAt !== undefined && !Number.isFinite(Date.parse(input.expiresAt))) {
      throw new Error('Invalid approval expiresAt');
    }
    const approval: ApprovalRequest = {
      id: `apr_${crypto.randomUUID().slice(0, 12)}`,
      sessionId: input.sessionId,
      address: input.address,
      title: input.title,
      description: input.description,
      commandOrAction: input.commandOrAction,
      risk: input.risk,
      diffPreview: input.diffPreview,
      state: 'pending',
      createdAt: new Date().toISOString(),
      planDigest: input.planDigest,
      planVersion: input.planVersion,
      expiresAt: input.expiresAt,
      scopeKind: input.scopeKind,
      targetCommit: input.targetCommit,
      targetWorktreeInstance: input.targetWorktreeInstance,
      visibilityNotice: input.visibilityNotice,
      boundMeta: input.boundMeta,
    };

    const promise = new Promise<{ decision: ApprovalDecision; note?: string }>((resolve, reject) => {
      const cleanup = () => {
        if (input.signal) {
          input.signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        this.expire(approval, 'Session aborted while awaiting approval');
      };

      input.signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(approval.id, {
        request: approval,
        resolve: (res) => {
          cleanup();
          resolve(res);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
    });

    this.emit(approval);
    return { approval, promise };
  }

  hasPending(approvalId: string): boolean {
    return this.pending.has(approvalId);
  }

  resolve(input: ResolveApprovalInput): ApprovalRequest {
    if (!['approve', 'approve_with_note', 'deny'].includes(input.decision)) {
      throw new Error('Invalid approval decision');
    }
    const entry = this.pending.get(input.approvalId);
    const existing = entry?.request ?? this.store.getApproval(input.approvalId);
    if (!existing) {
      throw new Error(`Approval not found: ${input.approvalId}`);
    }
    if (existing.state !== 'pending') {
      return existing;
    }
    if (existing.expiresAt && (!Number.isFinite(Date.parse(existing.expiresAt)) || Date.parse(existing.expiresAt) <= Date.now())) {
      const expired: ApprovalRequest = {
        ...existing,
        state: 'expired',
        resolvedAt: new Date().toISOString(),
      };
      this.pending.delete(input.approvalId);
      this.emit(expired);
      entry?.reject(new Error('Approval request has expired'));
      return expired;
    }
    if (!entry) {
      throw new Error('Approval is no longer waiting on this daemon');
    }

    const updated: ApprovalRequest = {
      ...existing,
      state: input.decision === 'deny' ? 'denied' : 'approved',
      decision: input.decision,
      note: input.note,
      resolvedBy: input.resolvedBy ?? 'mobile-user',
      resolvedAt: new Date().toISOString(),
    };

    this.pending.delete(input.approvalId);
    this.emit(updated);
    entry.resolve({ decision: input.decision, note: input.note });
    return updated;
  }

  verifyValidApproval(approvalId: string, expectedDigest?: string): ApprovalRequest {
    const approval = this.pending.get(approvalId)?.request ?? this.store.getApproval(approvalId);
    if (!approval) {
      throw new Error(`Approval not found: ${approvalId}`);
    }
    if (approval.state !== 'approved') {
      throw new Error(`审批未处于已批准状态（当前：${approval.state}）。`);
    }
    if (approval.expiresAt) {
      const expiresAtMs = Date.parse(approval.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
        throw new Error('审批已过期，请重新提交确认。');
      }
    }
    if (expectedDigest !== undefined && approval.planDigest !== expectedDigest) {
      throw new Error('审批摘要与当前操作内容不匹配。');
    }
    return approval;
  }

  private expire(approval: ApprovalRequest, reason: string): void {
    const entry = this.pending.get(approval.id);
    this.pending.delete(approval.id);
    this.emit({ ...approval, state: 'expired', resolvedAt: new Date().toISOString() });
    entry?.reject(new Error(reason));
  }

  expireOrphans(sessionIds: Set<string>): void {
    if (!sessionIds.size) return;
    for (const approval of this.store.listApprovals(-1)) {
      if (approval.state === 'pending' && sessionIds.has(approval.sessionId) && !this.hasPending(approval.id)) {
        this.expire(approval, 'Execution interrupted');
      }
    }
  }

  cancelAllPending(): void {
    for (const entry of this.pending.values()) {
      this.expire(entry.request, 'Daemon shutting down');
    }
  }
}
