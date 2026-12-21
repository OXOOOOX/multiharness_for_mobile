import type { ProjectBot } from './bots.js';
import type { ApprovalRequest, ResolveApprovalInput } from './approval.js';
import type { AssistantJob, AssistantMemoryState, AssistantProfile, JobDispatch, JobExecution } from './jobs.js';
import type { ProjectRequest } from './project.js';
import type { BridgeSessionsRequest } from './bridgeSessions.js';
import type { ProjectGroup, SavedSuggestion } from './projectGroups.js';
import type { NativeRequest } from './native.js';
import type { SessionEvent, UsageAggregate } from './events.js';
import type { CreateSessionInput, HostInfo, SessionSummary } from './harness.js';
import type { AntigravityThreadState } from './antigravity.js';
import type { ExperimentComparison, SubmitExperimentInput } from './experiments.js';
import type { ObservationState, ObservationTarget } from './observe.js';
import type { OrcaStatusResponse } from './orca.js';
import type { PatchPreviewRequest, PatchTransferRecord } from './patchTransfer.js';
import type { ExecutionPlan } from './plans.js';
import type {
  CollabTask,
  CollabWorkflowPresetInput,
  MailboxMessage,
  SendMailboxInput,
} from './mailbox.js';

export interface SystemSnapshot {
  hubHostId: string;
  projectGroups?: ProjectGroup[];
  bots?: ProjectBot[];
  savedSuggestions?: SavedSuggestion[];
  assistantProfiles?: AssistantProfile[];
  assistantMemory?: AssistantMemoryState;
  assistantScopedMemories?: Record<string, AssistantMemoryState>;
  hosts: HostInfo[];
  sessions: SessionSummary[];
  approvals: ApprovalRequest[];
  mailbox: MailboxMessage[];
  tasks: CollabTask[];
  jobs: AssistantJob[];
  usage: UsageAggregate;
  serverTime: string;
}

export type RpcAction =
  | { action: 'get_snapshot'; payload?: undefined }
  | { action: 'create_session'; payload: CreateSessionInput }
  | { action: 'send_prompt'; payload: { sessionId: string; prompt: string; requestId?: string; leaseToken?: string } }
  | { action: 'abort_session'; payload: { sessionId: string } }
  | { action: 'resolve_approval'; payload: ResolveApprovalInput }
  | { action: 'send_mailbox'; payload: SendMailboxInput }
  | { action: 'launch_collab_preset'; payload: CollabWorkflowPresetInput }
  | { action: 'observe_subscribe'; payload: { target: ObservationTarget; subscriptionId?: string } }
  | { action: 'observe_unsubscribe'; payload: { subscriptionId: string } }
  | { action: 'observe_pause'; payload: { subscriptionId: string; paused: boolean } };

export type ClientInboundFrame =
  | { type: 'snapshot'; snapshot: SystemSnapshot }
  | { type: 'host_update'; host: HostInfo }
  | { type: 'hosts_snapshot'; hosts: HostInfo[] }
  | { type: 'session_update'; session: SessionSummary }
  | { type: 'session_event'; event: SessionEvent }
  | { type: 'session_events_replaced'; sessionId: string; events: SessionEvent[] }
  | { type: 'jobs_snapshot'; jobs: AssistantJob[] }
  | { type: 'approval_update'; approval: ApprovalRequest }
  | { type: 'mailbox_message'; message: MailboxMessage }
  | { type: 'task_update'; task: CollabTask }
  | { type: 'saved_suggestions'; items: SavedSuggestion[] }
  | { type: 'assistant_memory'; memory: AssistantMemoryState; scope?: string }
  | { type: 'assistant_profiles'; profiles: AssistantProfile[] }
  | { type: 'bots'; bots: ProjectBot[] }
  | { type: 'project_groups'; groups: ProjectGroup[] }
  | { type: 'job_update'; job: AssistantJob }
  | { type: 'usage_update'; usage: UsageAggregate }
  | { type: 'observation_snapshot'; state: ObservationState }
  | { type: 'observation_delta'; subscriptionId: string; state: ObservationState }
  | { type: 'observation_closed'; subscriptionId: string; reason: string }
  | { type: 'orca_update'; status: OrcaStatusResponse }
  | { type: 'antigravity_update'; threads: AntigravityThreadState[] }
  | { type: 'plan_update'; plan: ExecutionPlan }
  | { type: 'patch_transfer_update'; transfer: PatchTransferRecord }
  | { type: 'experiment_update'; experiment: ExperimentComparison }
  | { type: 'features_update'; features: Record<string, boolean> }
  | { type: 'rpc_response'; requestId: string; ok: boolean; result?: unknown; error?: string };

export type ClientOutboundFrame = RpcAction & {
  type: 'rpc_request';
  requestId: string;
};

export type DaemonToHubFrame =
  | { type: 'execution_update'; execution: JobExecution }
  | { type: 'experiment_update'; experiment: ExperimentComparison }
  | { type: 'observation_push'; target: ObservationTarget; state: Partial<ObservationState> }
  | { type: 'daemon_register'; host: HostInfo; sessions: SessionSummary[]; proof?: string; protocolVersion?: number }
  | { type: 'daemon_heartbeat'; host: HostInfo }
  | { type: 'session_update'; session: SessionSummary }
  | { type: 'session_event'; event: SessionEvent }
  | { type: 'approval_update'; approval: ApprovalRequest }
  | { type: 'mailbox_message'; message: MailboxMessage }
  | { type: 'daemon_rpc_response'; requestId: string; ok: boolean; result?: unknown; error?: string };

export type DaemonAction = RpcAction
  | { action: 'project'; payload: ProjectRequest }
  | { action: 'bridge_sessions'; payload: BridgeSessionsRequest }
  | { action: 'native'; payload: NativeRequest }
  | { action: 'start_job'; payload: JobDispatch }
  | { action: 'get_execution'; payload: { id: string } }
  | { action: 'patch_preview'; payload: PatchPreviewRequest }
  | { action: 'patch_apply'; payload: { transferId: string; requestId: string; cwd: string; baseCommit: string; contentDigest: string; files: Array<{ path: string; kind: string; change: string; patch?: string; newContent?: string }> } }
  | { action: 'patch_cleanup'; payload: { cwd: string; worktreePath: string } }
  | { action: 'start_experiment'; payload: { experimentId: string; input: SubmitExperimentInput; commit: string; dirty: boolean; inputDigest: string } }
  | { action: 'cancel_experiment'; payload: { experimentId: string } }
  | { action: 'get_experiment'; payload: { experimentId: string } }
  | { action: 'observe_read'; payload: { target: ObservationTarget; cursorId?: string } }
  | { action: 'check_network'; payload?: undefined }
  | { action: 'probe_capabilities'; payload?: undefined };

export type HubToDaemonFrame =
  | { type: 'daemon_registered'; hubHostId: string; protocolVersion?: number }
  | { type: 'deliver_mailbox'; message: MailboxMessage }
  | ({ type: 'daemon_rpc_request'; requestId: string } & DaemonAction);
