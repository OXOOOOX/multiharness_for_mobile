import type { AgentAddress, HarnessKind } from './identity.js';

export const MAX_ARTIFACT_BYTES = 1_048_576; // 1MB per artifact
export const MAX_ARTIFACTS_PER_MESSAGE = 5;

export type ArtifactKind = 'markdown' | 'json' | 'patch' | 'text' | 'log';

export interface ArtifactAttachment {
  id: string;
  name: string;
  kind: ArtifactKind;
  mimeType: string;
  content: string;
  sizeBytes: number;
}

export type MailboxEndpoint = AgentAddress | 'human' | 'broadcast';

export interface MailboxMessage {
  id: string;
  from: MailboxEndpoint;
  to: MailboxEndpoint;
  topic: string;
  payload: string;
  diffPreview?: string;
  artifacts?: ArtifactAttachment[];
  taskId?: string;
  threadId?: string;
  autoDeliver: boolean;
  delivered: boolean;
  createdAt: string;
}

export interface SendMailboxInput {
  from?: MailboxEndpoint;
  to: MailboxEndpoint;
  topic: string;
  payload: string;
  diffPreview?: string;
  artifacts?: Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'> & { id?: string; sizeBytes?: number }>;
  taskId?: string;
  threadId?: string;
  autoDeliver?: boolean;
}

export type CollabTaskStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed';

export interface CollabStep {
  cwd?: string;
  stepIndex: number;
  role: 'planner' | 'coder' | 'reviewer' | string;
  hostId: string;
  harness: HarnessKind;
  remoteAgentId?: string;
  sessionId?: string;
  status: CollabTaskStatus;
  summary?: string;
}

export interface CollabTask {
  id: string;
  title: string;
  goal: string;
  cwd: string;
  useWorktree: boolean;
  requireHandoffApproval: boolean;
  status: CollabTaskStatus;
  currentStepIndex: number;
  steps: CollabStep[];
  createdAt: string;
  updatedAt: string;
}

export interface CollabWorkflowStepTarget {
  cwd?: string;
  hostId?: string;
  harness: HarnessKind;
  remoteAgentId?: string;
}

export interface CollabWorkflowPresetInput {
  title: string;
  goal: string;
  cwd?: string;
  useWorktree?: boolean;
  requireHandoffApproval?: boolean;
  planner: CollabWorkflowStepTarget;
  coder: CollabWorkflowStepTarget;
  reviewer: CollabWorkflowStepTarget;
}
