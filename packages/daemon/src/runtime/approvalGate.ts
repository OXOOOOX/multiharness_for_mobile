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
  }): { approval: ApprovalRequest; promise: Promise<{ decision: ApprovalDecision; note?: string }> } {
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
    };

    const promise = new Promise<{ decision: ApprovalDecision; note?: string }>((resolve, reject) => {
      const cleanup = () => {
        if (input.signal) {
          input.signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        const entry = this.pending.get(approval.id);
        if (!entry) return;
        this.pending.delete(approval.id);
        const expired: ApprovalRequest = {
          ...entry.request,
          state: 'expired',
          resolvedAt: new Date().toISOString(),
        };
        this.emit(expired);
        reject(new Error('Session aborted while awaiting approval'));
      };

      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener('abort', onAbort, { once: true });
      }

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
    const existing = this.pending.get(input.approvalId)?.request ?? this.store.getApproval(input.approvalId);
    if (!existing) {
      throw new Error(`Approval not found: ${input.approvalId}`);
    }
    if (existing.state !== 'pending') {
      return existing;
    }

    const updated: ApprovalRequest = {
      ...existing,
      state: input.decision === 'deny' ? 'denied' : 'approved',
      decision: input.decision,
      note: input.note,
      resolvedBy: input.resolvedBy ?? 'mobile-user',
      resolvedAt: new Date().toISOString(),
    };

    const entry = this.pending.get(input.approvalId);
    this.pending.delete(input.approvalId);
    this.emit(updated);
    if (entry) {
      entry.resolve({ decision: input.decision, note: input.note });
    }
    return updated;
  }

  cancelAllPending(): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(new Error('Daemon shutting down'));
    }
  }
}
