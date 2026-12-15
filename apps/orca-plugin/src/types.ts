import type { OrcaPluginContext } from '@multiharness/protocol';

export type OrcaPermission =
  | 'workspace:read'
  | 'agent:read'
  | 'history:read'
  | 'workspace:write';

export interface OrcaWorkspaceInfo {
  id: string;
  name?: string;
  cwd: string;
  branch?: string;
  hostId?: string;
  repoId?: string;
}

export interface OrcaAgentInfo {
  id: string;
  workspaceId?: string;
  name: string;
  status: string;
  agentType?: string;
}

export interface OrcaSessionSummary {
  id: string;
  workspaceId?: string;
  title?: string;
  status?: string;
  updatedAt?: string;
}

export type OrcaHostEventName =
  | 'workspace:changed'
  | 'permissions:changed'
  | 'agents:changed';

export interface OrcaHostEventPayloads {
  'workspace:changed': { workspace: OrcaWorkspaceInfo | null };
  'permissions:changed': { permissions: OrcaPermission[] };
  'agents:changed': { workspaceId?: string; agents: OrcaAgentInfo[] };
}

export interface OrcaHostApi {
  readonly api: {
    readonly version: string;
  };
  readonly apiVersion?: string;
  readonly host: {
    has(capability: OrcaPermission | string): boolean;
  };
  readonly workspace: {
    readContext(): Promise<OrcaWorkspaceInfo | null>;
    list(): Promise<OrcaWorkspaceInfo[]>;
    open(cwd: string): Promise<void>;
  };
  readonly agents: {
    list(workspaceId?: string): Promise<OrcaAgentInfo[]>;
  };
  readonly agent?: {
    listSessions(workspaceId?: string): Promise<OrcaSessionSummary[]>;
  };
  readonly events: {
    on<K extends OrcaHostEventName>(
      event: K,
      handler: (payload: OrcaHostEventPayloads[K]) => void,
    ): (() => void) | void;
  };
}

export interface WorkerCapabilitiesState {
  apiVersion: string;
  minHostApiVersion: string;
  apiSupported: boolean;
  workspaceScopedAgentsSupported: boolean;
  historySessionsSupported: boolean;
  permissions: {
    workspaceRead: boolean;
    agentRead: boolean;
    historyRead: boolean;
    workspaceWrite: boolean;
  };
  missingRequiredPermissions: OrcaPermission[];
  degraded: boolean;
  notices: string[];
  fallbackWebUrl: string;
}

export interface PluginGetContextRequest {
  action: 'get_context';
  workspaceId?: string;
  cwd?: string;
}

export interface PluginCreateDraftRequest {
  action: 'create_draft';
  title: string;
  prompt: string;
}

export interface PluginLocateWorkspaceRequest {
  action: 'locate_workspace';
  cwd: string;
  userInitiated: boolean;
}

export interface PluginSetPairingRequest {
  action: 'set_pairing';
  bindingId: string;
  workerToken: string;
  hubBaseUrl?: string;
  workspaceId?: string;
  cwd?: string;
}

export interface PluginClearStateRequest {
  action: 'clear_state';
}

export type PluginRpcRequest =
  | PluginGetContextRequest
  | PluginCreateDraftRequest
  | PluginLocateWorkspaceRequest
  | PluginSetPairingRequest
  | PluginClearStateRequest;

export interface PluginRpcError {
  code:
    | 'INVALID_REQUEST'
    | 'FORBIDDEN_ACTION'
    | 'UNPAIRED'
    | 'PROJECT_CHANGED'
    | 'PROJECT_MISMATCH'
    | 'UNAUTHORIZED'
    | 'BINDING_MISMATCH'
    | 'DRAFTS_DISABLED'
    | 'UNSAFE_WEB_URL'
    | 'HUB_UNREACHABLE'
    | 'HUB_ERROR'
    | 'USER_GESTURE_REQUIRED'
    | 'API_TOO_OLD'
    | 'PERMISSION_DENIED';
  message: string;
  fallbackWebUrl?: string;
}

export interface WorkerContextPayload {
  paired: boolean;
  context: OrcaPluginContext | null;
  capabilities: WorkerCapabilitiesState;
  workspace: OrcaWorkspaceInfo | null;
  agents: OrcaAgentInfo[];
  sessions: OrcaSessionSummary[];
}

export interface WorkerDraftPayload {
  draftId: string;
  webUrl: string;
}

export interface WorkerLocatePayload {
  located: boolean;
  cwd: string;
  reason?: 'PERMISSION_DENIED' | 'INVALID_CWD';
  manualHint?: string;
}

export interface WorkerPairingPayload {
  paired: boolean;
  bindingId: string;
}

export interface WorkerClearPayload {
  cleared: boolean;
}

export type PluginRpcSuccessResponse =
  | {
      ok: true;
      action: 'get_context';
      data: WorkerContextPayload;
    }
  | {
      ok: true;
      action: 'create_draft';
      data: WorkerDraftPayload;
    }
  | {
      ok: true;
      action: 'locate_workspace';
      data: WorkerLocatePayload;
    }
  | {
      ok: true;
      action: 'set_pairing';
      data: WorkerPairingPayload;
    }
  | {
      ok: true;
      action: 'clear_state';
      data: WorkerClearPayload;
    };

export interface PluginRpcFailureResponse {
  ok: false;
  action?: PluginRpcRequest['action'];
  error: PluginRpcError;
  meta?: {
    paired?: boolean;
    capabilities?: WorkerCapabilitiesState;
    workspace?: OrcaWorkspaceInfo | null;
  };
}

export type PluginRpcResponse = PluginRpcSuccessResponse | PluginRpcFailureResponse;

export type WorkerRequestFn = (req: PluginRpcRequest) => Promise<PluginRpcResponse>;

export interface PanelDeviceStatus {
  hostId: string;
  activeCount: number;
  needsYouCount: number;
  recentCompletedCount: number;
}

export interface PanelViewModel {
  status: 'ready' | 'unpaired' | 'degraded' | 'error';
  paired: boolean;
  loading: boolean;
  project: {
    name: string;
    cwd: string;
    branch?: string;
    hostId?: string;
  } | null;
  devices: PanelDeviceStatus[];
  needsYou: OrcaPluginContext['needsYou'];
  inProgress: OrcaPluginContext['inProgress'];
  recentCompleted: OrcaPluginContext['recentCompleted'];
  suggestions: OrcaPluginContext['suggestions'];
  draftComposer: {
    enabled: boolean;
    title: string;
    prompt: string;
    lastDraft: WorkerDraftPayload | null;
  };
  approvalJumpUrl: string | null;
  locate: {
    available: boolean;
    cwd: string | null;
    located: boolean | null;
    manualHint: string | null;
  };
  notices: string[];
  error: PluginRpcError | null;
  updatedAt: string | null;
}
