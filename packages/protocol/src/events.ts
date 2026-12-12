import type { AgentAddress, HarnessKind } from './identity.js';
import type { SessionStatus } from './harness.js';
import type { ApprovalDecision, ApprovalRequest } from './approval.js';
import type { MailboxMessage } from './mailbox.js';

export interface UsageRecord {
  id: string;
  sessionId: string;
  hostId: string;
  harness: HarnessKind;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number;
  createdAt: string;
}

export type SessionEventPayload =
  | { type: 'status'; status: SessionStatus; reason?: string }
  | { type: 'chunk'; role: 'assistant' | 'system' | 'stderr'; text: string }
  | { type: 'tool_call'; callId: string; toolName: string; argsPreview: string }
  | { type: 'tool_result'; callId: string; toolName: string; ok: boolean; outputPreview: string }
  | { type: 'diff'; summary: string; patch: string }
  | { type: 'approval_requested'; approval: ApprovalRequest }
  | {
      type: 'approval_resolved';
      approvalId: string;
      decision: ApprovalDecision;
      note?: string;
      resolvedBy: string;
    }
  | { type: 'usage'; usage: UsageRecord }
  | { type: 'mailbox'; message: MailboxMessage }
  | { type: 'error'; message: string; code?: string };

export type SessionEventType = SessionEventPayload['type'];

export type SessionEvent = SessionEventPayload & {
  id: string;
  sessionId: string;
  address: AgentAddress;
  ts: string;
};

export interface UsageAggregate {
  byHarness: Array<{
    harness: HarnessKind;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    sessionCount: number;
  }>;
  byHost: Array<{
    hostId: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    sessionCount: number;
  }>;
  totals: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    sessionCount: number;
  };
}
