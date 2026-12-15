export interface OrcaConnection {
  connectionId: string;
  runtimeId?: string;
  version?: string;
  hostScope: string;
  accountScope: string;
  status: 'disabled' | 'ready' | 'not_installed' | 'error' | 'stale';
  generation: number;
  lastSuccessAt?: string;
  lastError?: string;
  consecutiveFailures: number;
}

export interface OrcaHostCandidate {
  orcaHostId: string;
  label: string;
  kind: 'local' | 'ssh' | 'wsl' | 'remote';
  online: boolean;
}

export interface OrcaProjectCandidate {
  orcaProjectId: string;
  name: string;
  sourceRepoIds: string[];
  rootPath?: string;
}

export interface OrcaWorktreeCandidate {
  orcaHostId: string;
  projectId: string;
  repoId: string;
  worktreeId: string;
  instanceId: string;
  path: string;
  branch?: string;
}

/** Whitelisted read-only agent summary; excludes lastAssistantMessage, commands, and tokens. */
export interface OrcaAgentObservation {
  connectionId: string;
  orcaHostId: string;
  orcaSessionId: string;
  worktreeId?: string;
  instanceId?: string;
  agentType: string;
  status: string;
  displayName: string;
  observedAt: string;
  generation: number;
  stale?: boolean;
}

export interface OrcaBinding {
  bindingId: string;
  connectionId: string;
  orcaHostId: string;
  mhHostId: string;
  groupId?: string;
  orcaWorkspaceId?: string;
  instanceId?: string;
  realCwd: string;
  repoId?: string;
  commit?: string;
  bindingVersion: number;
  status: 'active' | 'stale' | 'revoked';
  confirmedAt: string;
}

export interface OrcaStatusResponse {
  enabled: boolean;
  connection: OrcaConnection;
  bindings: OrcaBinding[];
  observations: OrcaAgentObservation[];
  directSendGate: OrcaDirectSendGate;
}

export interface OrcaBindingRequest {
  action: 'bind' | 'unbind';
  bindingId?: string;
  connectionId?: string;
  orcaHostId?: string;
  mhHostId?: string;
  groupId?: string;
  orcaWorkspaceId?: string;
  instanceId?: string;
  realCwd?: string;
  repoId?: string;
  commit?: string;
  expectedVersion?: number;
}

export interface OrcaPluginContext {
  bindingId: string;
  projectName: string;
  hostId: string;
  cwd: string;
  branch?: string;
  needsYouCount: number;
  runningCount: number;
  recentCompletedCount: number;
  needsYou: Array<{ id: string; title: string; kind: 'approval' | 'input' | 'failed'; hostId: string; source: string }>;
  inProgress: Array<{ id: string; title: string; hostId: string; source: string; status: string }>;
  recentCompleted: Array<{ id: string; title: string; hostId: string; source: string; updatedAt: string }>;
  suggestions: Array<{ id: string; text: string; source: string }>;
  allowDrafts: boolean;
  webUrl: string;
  updatedAt: string;
}

export interface OrcaDraft {
  draftId: string;
  bindingId: string;
  hostId: string;
  cwd: string;
  title: string;
  /** Stored server-side; never transmitted in redirect/open URLs. */
  prompt: string;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
}

export interface OrcaDirectSendGate {
  agentId: string;
  orcaVersion?: string;
  stdinOnlyProven: boolean;
  toolApprovalBlockProven: boolean;
  receiptCorrelationProven: boolean;
  admitted: boolean;
  enabled: boolean;
  reasons: string[];
}
