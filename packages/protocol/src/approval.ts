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
}

export interface ResolveApprovalInput {
  approvalId: string;
  decision: ApprovalDecision;
  note?: string;
  resolvedBy?: string;
}
