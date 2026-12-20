import type { AgentAddress, HarnessKind } from './identity.js';
import type { ExternalVisibility, ObservationGranularity, ObservationMode, SourceCapabilityProfile, SourceKind, WriteOwnership } from './capabilities.js';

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

export interface AssistantModel {
  id: string;
  label?: string;
  /** False when the configured local model is not currently served. */
  available?: boolean;
  thinking: string[];
  defaultThinking?: string;
  isDefault?: boolean;
}

export interface DetectedHarness {
  kind: HarnessKind;
  displayName: string;
  available: boolean;
  acp?: boolean;
  defaultModel?: string;
  assistantModels?: AssistantModel[];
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
  hardware?: { cpu: string; cores: number; memoryBytes: number; gpus: string[] };
  jobs?: string[];
  nativeCwd?: string;
  connection?: 'direct' | 'tunnel';
  lastConnectionChangeAt?: string;
  lastConnectionChangeReason?: string;
  proxySummary?: string;
  harnessRemoteUrl?: string;
  harnessRemoteAgents?: HarnessRemoteAgentSummary[];
  capabilities?: SourceCapabilityProfile[];
  protocolVersion?: number;
  lastSeenAt: string;
}

export interface SessionSummary {
  sessionId: string;
  hostId: string;
  harness: HarnessKind;
  sourceKind?: SourceKind;
  accountScope?: string;
  remoteAgentId?: string;
  address: AgentAddress;
  title: string;
  cwd: string;
  worktreePath?: string;
  branchName?: string;
  externalSessionId?: string;
  native?: {
    state: 'managed' | 'readonly' | 'busy' | 'releasing';
    note?: string;
    ownership?: WriteOwnership;
    observationMode?: ObservationMode;
    granularity?: ObservationGranularity;
    visibility?: ExternalVisibility;
    leaseEpoch?: number;
    lastSuccessAt?: string;
    lastSourceWriteAt?: string;
  };
  model?: string;
  status: SessionStatus;
  requireApprovalBeforeApply: boolean;
  taskId?: string;
  role?: string;
  lastMessagePreview?: string;
  latestDiff?: string;
  parentSessionId?: string;
  forkedFromEventId?: string;
  branchLabel?: string;
  rewindCount?: number;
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

export interface UpdateSessionInput {
  title?: string;
  branchLabel?: string;
}

export interface ForkSessionInput {
  upToEventId?: string;
  title?: string;
  branchLabel?: string;
  prompt?: string;
}

export interface RewindSessionInput {
  upToEventId?: string;
  beforeEventId?: string;
  prompt?: string;
}
