import type { ExternalVisibility, SourceKind } from './capabilities.js';
import type { AssistantKind } from './jobs.js';
import type { ArtifactAttachment } from './mailbox.js';

export type PlanStepKind =
  | 'reply'
  | 'native_continue'
  | 'native_create'
  | 'background_readonly'
  | 'compute_train'
  | 'patch_transfer'
  | 'writeback';

export interface PlanStep {
  stepId: string;
  title: string;
  kind: PlanStepKind;
  hostId: string;
  accountScope?: string;
  sourceKind?: SourceKind;
  harness?: AssistantKind;
  model?: string;
  thinking?: string;
  cwd?: string;
  externalSessionId?: string;
  readOnly: boolean;
  allowWrite: boolean;
  dependsOn?: string[];
  inputSlice?: string;
  attachments?: ArtifactAttachment[];
  estimatedVisibility: ExternalVisibility;
  reason: string;
  budgetTokens?: number;
  timeoutMs?: number;
}

export interface ExecutionReceipt {
  stepId: string;
  attemptId: string;
  requestId: string;
  hostId: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'needs_reconcile' | 'blocked';
  output?: string;
  sessionId?: string;
  externalSessionId?: string;
  requestedTool?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface ExecutionPlan {
  planId: string;
  requestId: string;
  parentJobId?: string;
  version: number;
  digest: string;
  intent: string;
  userRequestedMode?: 'auto' | 'native' | 'background';
  chosenMode: 'reply' | 'native' | 'background' | 'mixed';
  strictNoTrace: boolean;
  steps: PlanStep[];
  allowedStepIds: string[];
  approvalId?: string;
  status: 'draft' | 'awaiting_approval' | 'approved' | 'running' | 'completed' | 'partial_failed' | 'denied' | 'expired' | 'cancelled' | 'needs_reconcile';
  receipts: ExecutionReceipt[];
  visibilityNotice?: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface VisibilityAck {
  ackKey: string;
  hostId: string;
  accountScope: string;
  sourceKind: SourceKind;
  configHash: string;
  acknowledgedAt: string;
}

export interface SubmitPlanInput {
  requestId: string;
  goal: string;
  assistant: AssistantKind;
  model?: string;
  thinking?: string;
  mode?: 'auto' | 'native' | 'background';
  strictNoTrace?: boolean;
  targetHostId?: string;
  targetHarness?: AssistantKind;
  targetCwd?: string;
  externalSessionId?: string;
  accountScope?: string;
  subtasks?: Array<{
    stepId: string;
    title: string;
    kind: PlanStepKind;
    hostId: string;
    harness?: AssistantKind;
    model?: string;
    thinking?: string;
    cwd?: string;
    readOnly: boolean;
    dependsOn?: string[];
    inputSlice?: string;
    attachments?: Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'> & { id?: string; sizeBytes?: number }>;
  }>;
  maxParallelSubtasks?: number;
}

export interface WritebackRequest {
  requestId: string;
  planId: string;
  targetHostId: string;
  targetHarness: AssistantKind;
  targetCwd: string;
  externalSessionId?: string;
  sessionId?: string;
  editedContent: string;
  selectedStepIds: string[];
}
