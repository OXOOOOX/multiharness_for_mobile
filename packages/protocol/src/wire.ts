import type { ApprovalRequest, ResolveApprovalInput } from './approval.js';
import type { SessionEvent, UsageAggregate } from './events.js';
import type { CreateSessionInput, HostInfo, SessionSummary } from './harness.js';
import type {
  CollabTask,
  CollabWorkflowPresetInput,
  MailboxMessage,
  SendMailboxInput,
} from './mailbox.js';

export interface SystemSnapshot {
  hubHostId: string;
  hosts: HostInfo[];
  sessions: SessionSummary[];
  approvals: ApprovalRequest[];
  mailbox: MailboxMessage[];
  tasks: CollabTask[];
  usage: UsageAggregate;
  serverTime: string;
}

export type RpcAction =
  | { action: 'get_snapshot'; payload?: undefined }
  | { action: 'create_session'; payload: CreateSessionInput }
  | { action: 'send_prompt'; payload: { sessionId: string; prompt: string } }
  | { action: 'abort_session'; payload: { sessionId: string } }
  | { action: 'resolve_approval'; payload: ResolveApprovalInput }
  | { action: 'send_mailbox'; payload: SendMailboxInput }
  | { action: 'launch_collab_preset'; payload: CollabWorkflowPresetInput };

export type ClientInboundFrame =
  | { type: 'snapshot'; snapshot: SystemSnapshot }
  | { type: 'host_update'; host: HostInfo }
  | { type: 'session_update'; session: SessionSummary }
  | { type: 'session_event'; event: SessionEvent }
  | { type: 'approval_update'; approval: ApprovalRequest }
  | { type: 'mailbox_message'; message: MailboxMessage }
  | { type: 'task_update'; task: CollabTask }
  | { type: 'usage_update'; usage: UsageAggregate }
  | { type: 'rpc_response'; requestId: string; ok: boolean; result?: unknown; error?: string };

export type ClientOutboundFrame = RpcAction & {
  type: 'rpc_request';
  requestId: string;
};

export type DaemonToHubFrame =
  | { type: 'daemon_register'; host: HostInfo; sessions: SessionSummary[] }
  | { type: 'daemon_heartbeat'; host: HostInfo }
  | { type: 'session_update'; session: SessionSummary }
  | { type: 'session_event'; event: SessionEvent }
  | { type: 'approval_update'; approval: ApprovalRequest }
  | { type: 'mailbox_message'; message: MailboxMessage }
  | { type: 'daemon_rpc_response'; requestId: string; ok: boolean; result?: unknown; error?: string };

export type HubToDaemonFrame =
  | { type: 'daemon_registered'; hubHostId: string }
  | { type: 'deliver_mailbox'; message: MailboxMessage }
  | ({ type: 'daemon_rpc_request'; requestId: string } & RpcAction);
