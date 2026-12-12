import type { AgentAddress, HarnessKind } from './identity.js';

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'completed'
  | 'failed'
  | 'aborted';

export interface HarnessCapability {
  streamingJson: boolean;
  resumeSession: boolean;
  worktreeSupport: boolean;
  interactiveApproval: boolean;
  isSimulation?: boolean;
}

export interface DetectedHarness {
  kind: HarnessKind;
  displayName: string;
  available: boolean;
  binaryPath?: string;
  version?: string;
  note?: string;
  capabilities: HarnessCapability;
}

export interface HarnessRemoteAgentSummary {
  id: string;
  label: string;
  backend: string;
  state: string;
}

export interface HostInfo {
  hostId: string;
  name: string;
  platform: string;
  arch: string;
  mode: 'hub' | 'hub-only' | 'spoke';
  online: boolean;
  addresses: string[];
  harnesses: DetectedHarness[];
  harnessRemoteUrl?: string;
  harnessRemoteAgents?: HarnessRemoteAgentSummary[];
  lastSeenAt: string;
}

export interface SessionSummary {
  sessionId: string;
  hostId: string;
  harness: HarnessKind;
  remoteAgentId?: string;
  address: AgentAddress;
  title: string;
  cwd: string;
  worktreePath?: string;
  branchName?: string;
  externalSessionId?: string;
  model?: string;
  status: SessionStatus;
  requireApprovalBeforeApply: boolean;
  taskId?: string;
  role?: string;
  lastMessagePreview?: string;
  latestDiff?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSessionInput {
  hostId?: string;
  harness: HarnessKind;
  remoteAgentId?: string;
  prompt: string;
  cwd?: string;
  title?: string;
  model?: string;
  useWorktree?: boolean;
  requireApprovalBeforeApply?: boolean;
  taskId?: string;
  role?: string;
}
