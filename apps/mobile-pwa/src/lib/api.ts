import type {
  AntigravityBinding,
  AntigravityThreadState,
  AntigravityTranscriptSlice,
  ApprovalRequest,
  AssistantJob,
  AssistantMemoryState,
  AssistantProfile,
  AuthSessionInfo,
  AuthSessionKind,
  BotRequest,
  BridgeSessionsRequest,
  BridgeSessionsResponse,
  ClientInboundFrame,
  CollabTask,
  CollabWorkflowPresetInput,
  CreateSessionInput,
  EditAssistantMemoryInput,
  EditAssistantProfileInput,
  EditProjectGroup,
  EditSuggestion,
  ExecutionPlan,
  ExperimentComparison,
  ForkAssistantThreadInput,
  ForkSessionInput,
  RewindAssistantThreadInput,
  RewindSessionInput,
  UpdateSessionInput,
  LocateResult,
  MailboxMessage,
  NativeRequest,
  NativeResponse,
  ObservationState,
  ObservationTarget,
  OrcaBinding,
  OrcaBindingRequest,
  OrcaDraft,
  OrcaHostCandidate,
  OrcaProjectCandidate,
  OrcaStatusResponse,
  OrcaWorktreeCandidate,
  PairingCodeResponse,
  PatchPreviewRequest,
  PatchPreviewResponse,
  PatchTransferRecord,
  PatchTransferRequest,
  ProjectBot,
  ProjectGroup,
  ProjectRequest,
  ProjectResponse,
  ResolveApprovalInput,
  RpcAction,
  SavedSuggestion,
  SendMailboxInput,
  SessionEvent,
  SessionSummary,
  SourceCapabilityProfile,
  SubmitExperimentInput,
  SubmitJobInput,
  SubmitPlanInput,
  SuggestionRequest,
  SuggestionResponse,
  SystemSnapshot,
  WorkerScope,
  WritebackRequest,
} from '@multiharness/protocol';

const TOKEN_STORAGE_KEY = 'multiharness.pairing.token';
const HUB_URL_STORAGE_KEY = 'multiharness.hub.url';
const DRAFT_PREFIX = 'multiharness.draft.';
const TAB_ID_STORAGE_KEY = 'multiharness.tab.id';

export function newRequestId(): string {
  // Private LAN deployments on HTTP may lack secure-context randomUUID().
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function getTabId(): string {
  try {
    const existing = sessionStorage.getItem(TAB_ID_STORAGE_KEY);
    if (existing) return existing;
    const created = `tab_${newRequestId()}`;
    sessionStorage.setItem(TAB_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return `tab_${newRequestId()}`;
  }
}

export function loadDraft(key: string): string {
  if (!key) return '';
  try {
    return localStorage.getItem(DRAFT_PREFIX + key) ?? '';
  } catch {
    return '';
  }
}

export function saveDraft(key: string, text: string): void {
  if (!key) return;
  try {
    if (text) {
      localStorage.setItem(DRAFT_PREFIX + key, text);
    } else {
      localStorage.removeItem(DRAFT_PREFIX + key);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function clearDraft(key: string): void {
  if (!key) return;
  try {
    localStorage.removeItem(DRAFT_PREFIX + key);
  } catch {
    // Ignore
  }
}

export interface ConnectionConfig {
  hubBaseUrl: string;
  token: string;
}

export function loadConnectionConfig(): ConnectionConfig {
  const url = new URL(window.location.href);
  const queryToken = url.searchParams.get('token');
  if (queryToken) {
    try {
      localStorage.setItem(TOKEN_STORAGE_KEY, queryToken);
    } catch {
      // Ignore
    }
    url.searchParams.delete('token');
    window.history.replaceState({}, '', url.toString());
  }

  let storedUrl = '';
  let storedToken = '';
  try {
    storedUrl = localStorage.getItem(HUB_URL_STORAGE_KEY) || '';
    storedToken = localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    // Ignore
  }
  return {
    hubBaseUrl: storedUrl.replace(/\/+$/, ''),
    token: storedToken,
  };
}

export function saveConnectionConfig(cfg: ConnectionConfig): void {
  const cleanUrl = cfg.hubBaseUrl.trim().replace(/\/+$/, '');
  try {
    if (cleanUrl) {
      localStorage.setItem(HUB_URL_STORAGE_KEY, cleanUrl);
    } else {
      localStorage.removeItem(HUB_URL_STORAGE_KEY);
    }
    if (cfg.token.trim()) {
      localStorage.setItem(TOKEN_STORAGE_KEY, cfg.token.trim());
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore
  }
}

export interface AntigravityBindingEditRequest {
  action: 'bind' | 'unbind' | 'enable' | 'disable' | 'authorize_thread' | 'revoke_thread';
  bindingId?: string;
  hostId?: string;
  accountScope?: string;
  workspaceCwd?: string;
  allowedTranscriptRoot?: string;
  conversationId?: string;
  enabled?: boolean;
  expectedVersion?: number;
}

export interface ModifyPlanPatch {
  goal?: string;
  mode?: 'auto' | 'native' | 'background';
  strictNoTrace?: boolean;
  targetHostId?: string;
  targetHarness?: 'codex' | 'gemini' | 'deepseek' | 'antigravity';
  targetCwd?: string;
  externalSessionId?: string;
  accountScope?: string;
  model?: string;
  thinking?: string;
  subtasks?: SubmitPlanInput['subtasks'];
  maxParallelSubtasks?: number;
  reason?: string;
}

export interface FollowUpNativeProposal {
  planId: string;
  stepId: string;
  requestedTool: string;
  createdAt: string;
  suggestedInput: SubmitPlanInput;
}

export class MultiHarnessApi {
  private activeWs: WebSocket | null = null;
  private pendingRpcs = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: number }
  >();

  constructor(private getConfig: () => ConnectionConfig) {}

  private buildHttpUrl(path: string): string {
    const { hubBaseUrl } = this.getConfig();
    return `${hubBaseUrl}${path}`;
  }

  private buildWsUrl(): string {
    const { hubBaseUrl, token } = this.getConfig();
    const base = hubBaseUrl
      ? new URL(hubBaseUrl)
      : new URL(window.location.origin);
    base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    base.pathname = '/ws/client';
    if (token) {
      base.searchParams.set('token', token);
    }
    return base.toString();
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const { token } = this.getConfig();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(this.buildHttpUrl(path), {
      ...init,
      credentials: 'include',
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    }
    return data as T;
  }

  // --- Auth & Pairing ---

  async exchangePairingCode(code: string): Promise<{ info: AuthSessionInfo; token?: string }> {
    return this.request<{ info: AuthSessionInfo; token?: string }>('/api/auth/exchange', {
      method: 'POST',
      body: JSON.stringify({ code: code.trim() }),
    });
  }

  async issuePairingCode(
    kind: AuthSessionKind,
    scope?: WorkerScope,
    ttlMs?: number,
  ): Promise<PairingCodeResponse> {
    return this.request<PairingCodeResponse>('/api/auth/pairing-code', {
      method: 'POST',
      body: JSON.stringify({ kind, scope, ttlMs }),
    });
  }

  async revokeAuth(input: { token?: string; bindingId?: string; kind?: AuthSessionKind } = {}): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/api/auth/revoke', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  // --- Core Snapshot & Sessions ---

  getSnapshot(): Promise<SystemSnapshot> {
    return this.request<SystemSnapshot>('/api/snapshot');
  }

  async submitJob(input: SubmitJobInput): Promise<AssistantJob> {
    const { job } = await this.request<{ job: AssistantJob }>('/api/jobs', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return job;
  }

  async createSession(input: CreateSessionInput): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.session;
  }

  bots(input: BotRequest): Promise<{ bots: ProjectBot[] }> {
    return this.request('/api/bots', { method: 'POST', body: JSON.stringify(input) });
  }

  suggest(input: SuggestionRequest): Promise<SuggestionResponse> {
    return this.request('/api/suggest', { method: 'POST', body: JSON.stringify(input) });
  }

  editSuggestion(input: EditSuggestion): Promise<{ items: SavedSuggestion[] }> {
    return this.request('/api/saved-suggestions', { method: 'POST', body: JSON.stringify(input) });
  }

  project(input: ProjectRequest, signal?: AbortSignal): Promise<ProjectResponse> {
    return this.request('/api/project', { method: 'POST', body: JSON.stringify(input), signal });
  }

  bridgeSessions(input: BridgeSessionsRequest, signal?: AbortSignal): Promise<BridgeSessionsResponse> {
    return this.request('/api/bridge-sessions', { method: 'POST', body: JSON.stringify(input), signal });
  }

  editProjectGroup(input: EditProjectGroup): Promise<{ groups: ProjectGroup[]; saved?: ProjectGroup }> {
    return this.request('/api/project-groups', { method: 'POST', body: JSON.stringify(input) });
  }

  listAssistantProfiles(): Promise<{ profiles: AssistantProfile[] }> {
    return this.request('/api/assistants');
  }

  editAssistantProfile(input: EditAssistantProfileInput): Promise<{ profiles: AssistantProfile[]; profile?: AssistantProfile }> {
    return this.request('/api/assistants', { method: 'POST', body: JSON.stringify(input) });
  }

  getAssistantMemory(scope = 'global'): Promise<{ memory: AssistantMemoryState; scope?: string }> {
    const qs = scope && scope !== 'global' ? `?scope=${encodeURIComponent(scope)}` : '';
    return this.request(`/api/assistant-memory${qs}`);
  }

  editAssistantMemory(input: EditAssistantMemoryInput): Promise<{ memory: AssistantMemoryState; scope?: string }> {
    return this.request('/api/assistant-memory', { method: 'POST', body: JSON.stringify(input) });
  }

  native(input: NativeRequest, signal?: AbortSignal): Promise<NativeResponse> {
    return this.request<NativeResponse>('/api/native', {
      signal,
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    requestId = newRequestId(),
    leaseToken?: string,
  ): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        body: JSON.stringify(
          leaseToken ? { prompt, requestId, leaseToken } : { prompt, requestId },
        ),
      },
    );
    return res.session;
  }

  async abortSession(sessionId: string): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/abort`,
      { method: 'POST', body: '{}' },
    );
    return res.session;
  }

  async listSessionEvents(sessionId: string): Promise<SessionEvent[]> {
    const res = await this.request<{ events: SessionEvent[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    return res.events;
  }

  async updateSession(sessionId: string, input: UpdateSessionInput): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'PATCH', body: JSON.stringify(input) },
    );
    return res.session;
  }

  async forkSession(
    sessionId: string,
    input: ForkSessionInput = {},
  ): Promise<{ session: SessionSummary; events: SessionEvent[] }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async rewindSession(
    sessionId: string,
    input: RewindSessionInput = {},
  ): Promise<{ session: SessionSummary; events: SessionEvent[] }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/rewind`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async forkAssistantThread(
    input: ForkAssistantThreadInput,
  ): Promise<{ threadId: string; jobs: AssistantJob[]; newJob?: AssistantJob }> {
    return this.request('/api/jobs/fork', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async rewindAssistantThread(
    input: RewindAssistantThreadInput,
  ): Promise<{ threadId: string; removedCount: number; jobs: AssistantJob[] }> {
    return this.request('/api/jobs/rewind', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async resolveApproval(input: ResolveApprovalInput): Promise<ApprovalRequest> {
    const res = await this.request<{ approval: ApprovalRequest }>(
      `/api/approvals/${encodeURIComponent(input.approvalId)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({
          decision: input.decision,
          ...(input.approveScope ? { approveScope: input.approveScope } : {}),
          note: input.note,
          resolvedBy: input.resolvedBy ?? 'web-console',
        }),
      },
    );
    return res.approval;
  }

  async sendMailbox(input: SendMailboxInput): Promise<MailboxMessage> {
    const res = await this.request<{ message: MailboxMessage }>('/api/mailbox', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.message;
  }

  async launchCollabPreset(input: CollabWorkflowPresetInput): Promise<CollabTask> {
    const res = await this.request<{ task: CollabTask }>('/api/tasks/preset', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.task;
  }

  // --- Features & Capabilities (A1) ---

  async getFeatures(): Promise<Record<string, boolean>> {
    const res = await this.request<{ features?: Record<string, boolean> } | Record<string, boolean>>('/api/features');
    if (res && typeof res === 'object' && 'features' in res && res.features && typeof res.features === 'object') {
      return res.features;
    }
    return res as Record<string, boolean>;
  }

  async setFeatures(patch: Record<string, boolean>): Promise<Record<string, boolean>> {
    const res = await this.request<{ features?: Record<string, boolean> } | Record<string, boolean>>('/api/features', {
      method: 'POST',
      body: JSON.stringify(patch),
    });
    if (res && typeof res === 'object' && 'features' in res && res.features && typeof res.features === 'object') {
      return res.features;
    }
    return res as Record<string, boolean>;
  }

  async getCapabilities(hostId?: string): Promise<SourceCapabilityProfile[]> {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    const res = await this.request<{ capabilities?: SourceCapabilityProfile[] } | SourceCapabilityProfile[]>(
      `/api/capabilities${qs}`,
    );
    return Array.isArray(res) ? res : (res.capabilities ?? []);
  }

  async checkHostNetwork(hostId?: string): Promise<{
    ok: boolean;
    proxySummary: string;
    checkedAt: string;
    targets: Array<{ name: string; ok: boolean; status?: number; latencyMs: number; error?: string }>;
  }> {
    return this.request('/api/hosts/check-network', {
      method: 'POST',
      body: JSON.stringify({ hostId }),
    });
  }

  async probeCapabilities(hostId?: string): Promise<SourceCapabilityProfile[]> {
    const res = await this.request<{ capabilities?: SourceCapabilityProfile[] } | SourceCapabilityProfile[]>(
      '/api/capabilities/probe',
      {
        method: 'POST',
        body: JSON.stringify(hostId ? { hostId } : {}),
      },
    );
    return Array.isArray(res) ? res : (res.capabilities ?? []);
  }

  // --- Orca Read-Only Integration (A1 / B1 / C2) ---

  getOrcaStatus(): Promise<OrcaStatusResponse> {
    return this.request<OrcaStatusResponse>('/api/orca/status');
  }

  getOrcaCandidates(): Promise<{
    hosts: OrcaHostCandidate[];
    projects: OrcaProjectCandidate[];
    worktrees: OrcaWorktreeCandidate[];
  }> {
    return this.request('/api/orca/candidates');
  }

  editOrcaBinding(req: OrcaBindingRequest): Promise<{
    binding?: OrcaBinding;
    bindings?: OrcaBinding[];
    status?: OrcaStatusResponse;
  }> {
    return this.request('/api/orca/bindings', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  // --- Antigravity Desktop / IDE / CLI Read-Only Sources (A2) ---

  getAntigravityBindings(): Promise<{
    bindings: AntigravityBinding[];
    threads: AntigravityThreadState[];
  }> {
    return this.request('/api/antigravity/bindings');
  }

  editAntigravityBinding(req: AntigravityBindingEditRequest): Promise<{
    binding?: AntigravityBinding;
    bindings?: AntigravityBinding[];
    threads?: AntigravityThreadState[];
  }> {
    return this.request('/api/antigravity/bindings', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  readAntigravityThread(bindingId: string, conversationId: string): Promise<AntigravityTranscriptSlice> {
    return this.request<AntigravityTranscriptSlice>(
      `/api/antigravity/threads/${encodeURIComponent(bindingId)}/${encodeURIComponent(conversationId)}`,
    );
  }

  locateAntigravityThread(bindingId: string, conversationId: string): Promise<LocateResult> {
    return this.request<LocateResult>('/api/antigravity/locate', {
      method: 'POST',
      body: JSON.stringify({ bindingId, conversationId }),
    });
  }

  // --- Patch Transfer (B5) ---

  previewPatchTransfer(req: PatchPreviewRequest): Promise<PatchPreviewResponse> {
    return this.request<PatchPreviewResponse>('/api/patch-transfer/preview', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  async requestPatchTransfer(req: PatchTransferRequest): Promise<PatchTransferRecord> {
    const res = await this.request<{ transfer?: PatchTransferRecord } | PatchTransferRecord>(
      '/api/patch-transfer/request',
      {
        method: 'POST',
        body: JSON.stringify(req),
      },
    );
    return 'transfer' in res && res.transfer ? res.transfer : (res as PatchTransferRecord);
  }

  async listPatchTransfers(): Promise<PatchTransferRecord[]> {
    const res = await this.request<{ transfers?: PatchTransferRecord[] } | PatchTransferRecord[]>(
      '/api/patch-transfer',
    );
    return Array.isArray(res) ? res : (res.transfers ?? []);
  }

  async cleanupPatchTransfer(transferId: string): Promise<PatchTransferRecord> {
    const res = await this.request<{ transfer?: PatchTransferRecord } | PatchTransferRecord>(
      '/api/patch-transfer/cleanup',
      {
        method: 'POST',
        body: JSON.stringify({ transferId }),
      },
    );
    return 'transfer' in res && res.transfer ? res.transfer : (res as PatchTransferRecord);
  }

  // --- Execution Plans & Subtasks (D1 / E1) ---

  async submitPlan(input: SubmitPlanInput): Promise<ExecutionPlan> {
    const res = await this.request<{ plan?: ExecutionPlan } | ExecutionPlan>('/api/plans', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'plan' in res && res.plan ? res.plan : (res as ExecutionPlan);
  }

  async listPlans(): Promise<ExecutionPlan[]> {
    const res = await this.request<{ plans?: ExecutionPlan[] } | ExecutionPlan[]>('/api/plans');
    return Array.isArray(res) ? res : (res.plans ?? []);
  }

  async getPlan(id: string): Promise<{ plan: ExecutionPlan; followUps?: FollowUpNativeProposal[] }> {
    const res = await this.request<{ plan: ExecutionPlan; followUps?: FollowUpNativeProposal[] }>(
      `/api/plans/${encodeURIComponent(id)}`,
    );
    return res;
  }

  async modifyPlan(id: string, patch: ModifyPlanPatch): Promise<ExecutionPlan> {
    const res = await this.request<{ plan?: ExecutionPlan } | ExecutionPlan>(
      `/api/plans/${encodeURIComponent(id)}/modify`,
      {
        method: 'POST',
        body: JSON.stringify(patch),
      },
    );
    return 'plan' in res && res.plan ? res.plan : (res as ExecutionPlan);
  }

  async cancelPlan(id: string): Promise<ExecutionPlan> {
    const res = await this.request<{ plan?: ExecutionPlan } | ExecutionPlan>(
      `/api/plans/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        body: '{}',
      },
    );
    return 'plan' in res && res.plan ? res.plan : (res as ExecutionPlan);
  }

  async prepareWriteback(
    planId: string,
    req: Omit<WritebackRequest, 'planId'> & { planId?: string },
  ): Promise<{ approval: ApprovalRequest; plan?: ExecutionPlan }> {
    return this.request<{ approval: ApprovalRequest; plan?: ExecutionPlan }>(
      `/api/plans/${encodeURIComponent(planId)}/writeback`,
      {
        method: 'POST',
        body: JSON.stringify({ ...req, planId }),
      },
    );
  }

  // --- Dual-LR Experiments (E3) ---

  async submitExperiment(input: SubmitExperimentInput): Promise<ExperimentComparison> {
    const res = await this.request<{ experiment?: ExperimentComparison } | ExperimentComparison>('/api/experiments', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'experiment' in res && res.experiment ? res.experiment : (res as ExperimentComparison);
  }

  async listExperiments(): Promise<ExperimentComparison[]> {
    const res = await this.request<{ experiments?: ExperimentComparison[] } | ExperimentComparison[]>(
      '/api/experiments',
    );
    return Array.isArray(res) ? res : (res.experiments ?? []);
  }

  async getExperiment(id: string): Promise<ExperimentComparison> {
    const res = await this.request<{ experiment?: ExperimentComparison } | ExperimentComparison>(
      `/api/experiments/${encodeURIComponent(id)}`,
    );
    return 'experiment' in res && res.experiment ? res.experiment : (res as ExperimentComparison);
  }

  async cancelExperiment(id: string): Promise<ExperimentComparison> {
    const res = await this.request<{ experiment?: ExperimentComparison } | ExperimentComparison>(
      `/api/experiments/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        body: '{}',
      },
    );
    return 'experiment' in res && res.experiment ? res.experiment : (res as ExperimentComparison);
  }

  // --- Drafts & Observation Revocation (B3 / C2) ---

  async loadDraftById(draftId: string): Promise<OrcaDraft> {
    const res = await this.request<{ draft?: OrcaDraft } | OrcaDraft>(
      `/api/drafts/${encodeURIComponent(draftId)}`,
    );
    return 'draft' in res && res.draft ? res.draft : (res as OrcaDraft);
  }

  async revokeObservation(target: ObservationTarget): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/api/observe/revoke', {
      method: 'POST',
      body: JSON.stringify({ target }),
    });
  }

  // --- WebSocket & RPC ---

  sendRpc<T = unknown>(action: RpcAction, timeoutMs = 15_000): Promise<T> {
    const ws = this.activeWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('WebSocket 未连接，无法发送 RPC 请求。'));
    }
    const requestId = newRequestId();
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject(new Error(`RPC 请求超时 (${action.action})`));
      }, timeoutMs);
      this.pendingRpcs.set(requestId, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });
      ws.send(JSON.stringify({ type: 'rpc_request', requestId, ...action }));
    });
  }

  observeSubscribe(target: ObservationTarget, subscriptionId?: string): Promise<ObservationState> {
    return this.sendRpc<ObservationState>({
      action: 'observe_subscribe',
      payload: { target, subscriptionId },
    });
  }

  observeUnsubscribe(subscriptionId: string): Promise<void> {
    return this.sendRpc<void>({
      action: 'observe_unsubscribe',
      payload: { subscriptionId },
    });
  }

  observePause(subscriptionId: string, paused: boolean): Promise<ObservationState> {
    return this.sendRpc<ObservationState>({
      action: 'observe_pause',
      payload: { subscriptionId, paused },
    });
  }

  connectWs(
    onFrame: (frame: ClientInboundFrame) => void,
    onStatusChange: (status: 'connecting' | 'connected' | 'disconnected' | 'unauthorized') => void,
  ): () => void {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let attempt = 0;

    const rejectAllPending = (reason: string) => {
      for (const [id, entry] of this.pendingRpcs.entries()) {
        window.clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pendingRpcs.delete(id);
      }
    };

    const connect = () => {
      if (closed) return;
      onStatusChange('connecting');
      ws = new WebSocket(this.buildWsUrl());
      this.activeWs = ws;

      ws.onopen = () => {
        attempt = 0;
        onStatusChange('connected');
      };

      ws.onmessage = (evt) => {
        if (closed) return;
        try {
          const frame = JSON.parse(String(evt.data)) as ClientInboundFrame;
          if (frame.type === 'rpc_response') {
            const pending = this.pendingRpcs.get(frame.requestId);
            if (pending) {
              window.clearTimeout(pending.timer);
              this.pendingRpcs.delete(frame.requestId);
              if (frame.ok) {
                pending.resolve(frame.result);
              } else {
                pending.reject(new Error(frame.error || 'RPC 请求失败'));
              }
            }
          }
          onFrame(frame);
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = (evt) => {
        if (this.activeWs === ws) {
          this.activeWs = null;
        }
        rejectAllPending('WebSocket 连接已关闭');
        if (closed) return;
        if (evt.code === 1008) {
          onStatusChange('unauthorized');
          return;
        }
        onStatusChange('disconnected');
        const delay = Math.min(10000, 800 * 2 ** attempt);
        attempt++;
        retryTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      if (this.activeWs === ws) {
        this.activeWs = null;
      }
      rejectAllPending('WebSocket 连接已断开');
      ws?.close();
    };
  }
}
