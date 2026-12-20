import type { AgentAddress } from './identity.js';

export type ApprovalRisk = 'low' | 'medium' | 'high';

export type ApprovalDecision = 'approve' | 'deny' | 'approve_with_note';

export type ApprovalState = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  address: AgentAddress;
  title: string;
  description: string;
  commandOrAction: string;
  risk: ApprovalRisk;
  diffPreview?: string;
  state: ApprovalState;
  decision?: ApprovalDecision;
  note?: string;
  resolvedBy?: string;
  createdAt: string;
  resolvedAt?: string;
  planDigest?: string;
  planVersion?: number;
  expiresAt?: string;
  scopeKind?: 'readonly_plan' | 'write' | 'model_switch' | 'scope_expand' | 'patch_transfer' | 'experiment' | 'writeback' | 'tool';
  targetCommit?: string;
  targetWorktreeInstance?: string;
  visibilityNotice?: string;
  boundMeta?: Record<string, string>;
}

export interface ResolveApprovalInput {
  approvalId: string;
  decision: ApprovalDecision;
  approveScope?: 'once' | 'session_readonly';
  note?: string;
  resolvedBy?: string;
}
