import type { OrcaPluginContext } from '@multiharness/protocol';
import type {
  OrcaAgentInfo,
  OrcaHostApi,
  OrcaPermission,
  OrcaSessionSummary,
  OrcaWorkspaceInfo,
  PluginRpcRequest,
  PluginRpcResponse,
  WorkerCapabilitiesState,
} from './types.js';

export const MIN_HOST_API_VERSION = '1.9.0';
export const WORKSPACE_SCOPED_AGENTS_VERSION = '1.10.0';
const DEFAULT_HUB_BASE_URL = 'http://127.0.0.1:4311';

const ALLOWED_ACTIONS = new Set([
  'get_context',
  'create_draft',
  'locate_workspace',
  'set_pairing',
  'clear_state',
]);

const FORBIDDEN_REQUEST_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'url',
  'path',
  'endpoint',
  'route',
  'method',
  'headers',
  'query',
  'approved',
  'execute',
  'send',
]);

const FORBIDDEN_API_FRAGMENTS = [
  '/api/snapshot',
  '/api/approvals',
  '/api/jobs',
  '/api/sessions',
  '/api/pairing',
  '/api/native',
  '/api/project',
  '/ws/client',
];

const ACTION_ALLOWED_KEYS: Record<PluginRpcRequest['action'], ReadonlySet<string>> = {
  get_context: new Set(['action', 'workspaceId', 'cwd']),
  create_draft: new Set(['action', 'title', 'prompt']),
  locate_workspace: new Set(['action', 'cwd', 'userInitiated']),
  set_pairing: new Set(['action', 'bindingId', 'workerToken', 'hubBaseUrl', 'workspaceId', 'cwd']),
  clear_state: new Set(['action']),
};

const FORBIDDEN_URL_PARAM_KEYS = new Set([
  'prompt',
  'body',
  'content',
  'text',
  'token',
  'workertoken',
  'secret',
  'api_key',
  'apikey',
  'password',
  'authorization',
]);

export interface OrcaPluginWorkerOptions {
  hostApi: OrcaHostApi;
  hubBaseUrl?: string;
  webFallbackUrl?: string;
  fetchImpl?: typeof fetch;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string): [number, number, number] => {
    const cleaned = v.trim().replace(/^v/i, '').split('-')[0] ?? '0.0.0';
    const parts = cleaned.split('.');
    const major = Number.parseInt(parts[0] ?? '0', 10);
    const minor = Number.parseInt(parts[1] ?? '0', 10);
    const patch = Number.parseInt(parts[2] ?? '0', 10);
    return [
      Number.isFinite(major) && major >= 0 ? major : 0,
      Number.isFinite(minor) && minor >= 0 ? minor : 0,
      Number.isFinite(patch) && patch >= 0 ? patch : 0,
    ];
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) {
      return pa[i] > pb[i] ? 1 : -1;
    }
  }
  return 0;
}

export function validateLoopbackHubUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Hub URL must be a valid http://127.0.0.1:<port> or http://localhost:<port> URL');
  }

  if (parsed.protocol !== 'http:') {
    throw new Error('Hub URL must use http: on loopback');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error('Hub URL host must be strictly 127.0.0.1 or localhost');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Hub URL must not embed credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Hub URL must not contain query parameters or fragments');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('Hub base URL must not contain a non-root path');
  }

  return parsed.origin;
}

function validateSafeWebUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_URL_PARAM_KEYS.has(key.toLowerCase())) {
      return null;
    }
  }
  return parsed;
}

function isSafeDraftWebUrl(
  rawUrl: string,
  draftId: string,
  prompt: string,
  workerSecret: string,
): boolean {
  const parsed = validateSafeWebUrl(rawUrl);
  if (!parsed) return false;

  const hasDraftIdInQuery = parsed.searchParams.get('draftId') === draftId;
  const hasDraftIdInPath = parsed.pathname.split('/').includes(draftId);
  if (!hasDraftIdInQuery && !hasDraftIdInPath) {
    return false;
  }

  if (workerSecret && rawUrl.includes(workerSecret)) {
    return false;
  }

  const trimmedPrompt = prompt.trim();
  const encodedPrompt = encodeURIComponent(trimmedPrompt);
  for (const [key, value] of parsed.searchParams.entries()) {
    if (key === 'draftId') continue;
    if (value === trimmedPrompt || value.includes(encodedPrompt)) {
      return false;
    }
    if (trimmedPrompt.length >= 4 && value.includes(trimmedPrompt)) {
      return false;
    }
  }

  if (trimmedPrompt.length >= 4) {
    const hash = parsed.hash;
    const pathWithoutDraftId = parsed.pathname.replaceAll(draftId, '');
    if (
      hash.includes(trimmedPrompt) ||
      hash.includes(encodedPrompt) ||
      pathWithoutDraftId.includes(trimmedPrompt) ||
      pathWithoutDraftId.includes(encodedPrompt)
    ) {
      return false;
    }
  }

  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenFragment(text: string): boolean {
  const lower = text.toLowerCase();
  return FORBIDDEN_API_FRAGMENTS.some((fragment) => lower.includes(fragment));
}

function isValidContextPayload(value: unknown): value is OrcaPluginContext {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.bindingId === 'string' &&
    value.bindingId.length > 0 &&
    typeof value.projectName === 'string' &&
    typeof value.hostId === 'string' &&
    typeof value.cwd === 'string' &&
    typeof value.needsYouCount === 'number' &&
    typeof value.runningCount === 'number' &&
    typeof value.recentCompletedCount === 'number' &&
    Array.isArray(value.needsYou) &&
    Array.isArray(value.inProgress) &&
    Array.isArray(value.recentCompleted) &&
    Array.isArray(value.suggestions) &&
    typeof value.allowDrafts === 'boolean' &&
    typeof value.webUrl === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

export class OrcaPluginWorker {
  readonly #hostApi: OrcaHostApi;
  readonly #fetchImpl: typeof fetch;
  readonly #webFallbackUrl: string;
  #hubOrigin: string;
  #workerToken: string | null = null;
  #bindingId: string | null = null;
  #pairedWorkspaceId: string | null = null;
  #pairedCwd: string | null = null;
  #lastWorkspaceKey: string | null = null;
  #cachedContext: OrcaPluginContext | null = null;
  #unsubscribers: Array<() => void> = [];
  #started = false;

  constructor(options: OrcaPluginWorkerOptions) {
    if (!options || !options.hostApi) {
      throw new Error('OrcaPluginWorker requires hostApi');
    }
    this.#hostApi = options.hostApi;
    this.#hubOrigin = validateLoopbackHubUrl(options.hubBaseUrl ?? DEFAULT_HUB_BASE_URL);
    this.#webFallbackUrl = options.webFallbackUrl
      ? (validateSafeWebUrl(options.webFallbackUrl)?.toString() ?? `${this.#hubOrigin}/`)
      : `${this.#hubOrigin}/`;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;

    const unsubWorkspace = this.#hostApi.events.on('workspace:changed', (payload) => {
      const nextKey = this.#buildWorkspaceKey(payload?.workspace ?? null);
      if (this.#lastWorkspaceKey !== null && nextKey !== this.#lastWorkspaceKey) {
        this.clearState();
      } else if (
        payload?.workspace &&
        ((this.#pairedWorkspaceId && payload.workspace.id !== this.#pairedWorkspaceId) ||
          (this.#pairedCwd && payload.workspace.cwd !== this.#pairedCwd))
      ) {
        this.clearState();
      } else {
        this.#cachedContext = null;
      }
    });
    if (typeof unsubWorkspace === 'function') {
      this.#unsubscribers.push(unsubWorkspace);
    }

    const unsubPermissions = this.#hostApi.events.on('permissions:changed', () => {
      this.#cachedContext = null;
    });
    if (typeof unsubPermissions === 'function') {
      this.#unsubscribers.push(unsubPermissions);
    }
  }

  stop(): void {
    for (const unsub of this.#unsubscribers) {
      try {
        unsub();
      } catch {
        // Ignore unsubscribe failures during shutdown.
      }
    }
    this.#unsubscribers = [];
    this.#started = false;
    this.clearState();
  }

  unbind(): void {
    this.clearState();
  }

  clearState(): void {
    this.#workerToken = null;
    this.#bindingId = null;
    this.#pairedWorkspaceId = null;
    this.#pairedCwd = null;
    this.#lastWorkspaceKey = null;
    this.#cachedContext = null;
  }

  isPaired(): boolean {
    return Boolean(this.#workerToken && this.#bindingId);
  }

  getBindingId(): string | null {
    return this.#bindingId;
  }

  getHubOrigin(): string {
    return this.#hubOrigin;
  }

  getCapabilities(): WorkerCapabilitiesState {
    const apiVersion = this.#getHostApiVersion();
    const apiSupported = compareSemver(apiVersion, MIN_HOST_API_VERSION) >= 0;
    const workspaceScopedAgentsSupported =
      compareSemver(apiVersion, WORKSPACE_SCOPED_AGENTS_VERSION) >= 0;
    const historySessionsSupported =
      apiSupported && typeof this.#hostApi.agent?.listSessions === 'function';

    const workspaceRead = this.#hasPermission('workspace:read');
    const agentRead = this.#hasPermission('agent:read');
    const historyRead = this.#hasPermission('history:read');
    const workspaceWrite = this.#hasPermission('workspace:write');

    const missingRequiredPermissions: OrcaPermission[] = [];
    if (!workspaceRead) missingRequiredPermissions.push('workspace:read');
    if (!agentRead) missingRequiredPermissions.push('agent:read');

    const notices: string[] = [];
    if (!apiSupported) {
      notices.push(
        `Orca Host API ${apiVersion} is below minimum ${MIN_HOST_API_VERSION}. Degraded to readContext-only mode; use MultiHarness Web console (${this.#webFallbackUrl}).`,
      );
    } else if (!workspaceScopedAgentsSupported) {
      notices.push(
        `Orca Host API ${apiVersion} is below ${WORKSPACE_SCOPED_AGENTS_VERSION}; workspace-scoped agents.list is disabled (using workspace.readContext fallback). Full controls remain available in Web console (${this.#webFallbackUrl}).`,
      );
    }

    if (missingRequiredPermissions.length > 0) {
      notices.push(
        `Missing Orca permission(s): ${missingRequiredPermissions.join(', ')}. Some host context is unavailable; open MultiHarness Web console (${this.#webFallbackUrl}) for full status.`,
      );
    }

    if (!historyRead && apiSupported) {
      notices.push('Optional permission history:read is not granted; Orca session list is omitted.');
    }

    if (!workspaceWrite) {
      notices.push('Optional permission workspace:write is not granted; locate uses manual path hint.');
    }

    const degraded =
      !apiSupported ||
      !workspaceScopedAgentsSupported ||
      missingRequiredPermissions.length > 0;

    return {
      apiVersion,
      minHostApiVersion: MIN_HOST_API_VERSION,
      apiSupported,
      workspaceScopedAgentsSupported,
      historySessionsSupported,
      permissions: {
        workspaceRead,
        agentRead,
        historyRead,
        workspaceWrite,
      },
      missingRequiredPermissions,
      degraded,
      notices,
      fallbackWebUrl: this.#webFallbackUrl,
    };
  }

  async handlePanelRequest(rawReq: unknown): Promise<PluginRpcResponse> {
    if (!isPlainRecord(rawReq)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Panel RPC request must be a plain object',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    for (const key of Object.keys(rawReq)) {
      if (FORBIDDEN_REQUEST_KEYS.has(key)) {
        return {
          ok: false,
          error: {
            code: 'FORBIDDEN_ACTION',
            message: `Forbidden request field: ${key}`,
            fallbackWebUrl: this.#webFallbackUrl,
          },
        };
      }
      const val = rawReq[key];
      if (typeof val === 'string' && key !== 'prompt' && key !== 'title' && hasForbiddenFragment(val)) {
        return {
          ok: false,
          error: {
            code: 'FORBIDDEN_ACTION',
            message: 'Direct access to protected Hub API paths is not permitted',
            fallbackWebUrl: this.#webFallbackUrl,
          },
        };
      }
    }

    const action = rawReq.action;
    if (typeof action !== 'string' || !ALLOWED_ACTIONS.has(action)) {
      return {
        ok: false,
        error: {
          code: 'FORBIDDEN_ACTION',
          message: `Unsupported or forbidden plugin action: ${String(action)}`,
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    const typedAction = action as PluginRpcRequest['action'];
    const allowedKeys = ACTION_ALLOWED_KEYS[typedAction];
    for (const key of Object.keys(rawReq)) {
      if (!allowedKeys.has(key)) {
        return {
          ok: false,
          action: typedAction,
          error: {
            code: 'INVALID_REQUEST',
            message: `Unexpected field "${key}" for action "${typedAction}"`,
            fallbackWebUrl: this.#webFallbackUrl,
          },
        };
      }
    }

    switch (typedAction) {
      case 'set_pairing':
        return this.#handleSetPairing(rawReq);
      case 'clear_state':
        this.clearState();
        return { ok: true, action: 'clear_state', data: { cleared: true } };
      case 'get_context':
        return this.#handleGetContext(rawReq);
      case 'create_draft':
        return this.#handleCreateDraft(rawReq);
      case 'locate_workspace':
        return this.#handleLocateWorkspace(rawReq);
    }
  }

  #getHostApiVersion(): string {
    return this.#hostApi.apiVersion ?? this.#hostApi.api?.version ?? '0.0.0';
  }

  #hasPermission(cap: OrcaPermission): boolean {
    try {
      return Boolean(this.#hostApi.host?.has?.(cap));
    } catch {
      return false;
    }
  }

  #buildWorkspaceKey(workspace: OrcaWorkspaceInfo | null): string | null {
    if (!workspace) return null;
    return `${workspace.id}::${workspace.cwd}`;
  }

  async #readCurrentWorkspace(
    capabilities: WorkerCapabilitiesState,
  ): Promise<OrcaWorkspaceInfo | null> {
    if (!capabilities.permissions.workspaceRead) {
      return null;
    }
    try {
      return await this.#hostApi.workspace.readContext();
    } catch {
      return null;
    }
  }

  #handleSetPairing(rawReq: Record<string, unknown>): PluginRpcResponse {
    const bindingId = typeof rawReq.bindingId === 'string' ? rawReq.bindingId.trim() : '';
    const workerSecret = typeof rawReq.workerToken === 'string' ? rawReq.workerToken.trim() : '';
    if (!bindingId || bindingId.length > 256 || /[\r\n\s]/.test(bindingId)) {
      return {
        ok: false,
        action: 'set_pairing',
        error: {
          code: 'INVALID_REQUEST',
          message: 'bindingId must be a valid non-empty identifier',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }
    if (!workerSecret || /[\r\n\s]/.test(workerSecret)) {
      return {
        ok: false,
        action: 'set_pairing',
        error: {
          code: 'INVALID_REQUEST',
          message: 'workerToken must be a non-empty credential without whitespace',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    if (rawReq.hubBaseUrl !== undefined) {
      if (typeof rawReq.hubBaseUrl !== 'string') {
        return {
          ok: false,
          action: 'set_pairing',
          error: {
            code: 'INVALID_REQUEST',
            message: 'hubBaseUrl must be a string',
            fallbackWebUrl: this.#webFallbackUrl,
          },
        };
      }
      try {
        this.#hubOrigin = validateLoopbackHubUrl(rawReq.hubBaseUrl);
      } catch (err) {
        return {
          ok: false,
          action: 'set_pairing',
          error: {
            code: 'INVALID_REQUEST',
            message: err instanceof Error ? err.message : 'Invalid hubBaseUrl',
            fallbackWebUrl: this.#webFallbackUrl,
          },
        };
      }
    }

    const workspaceId =
      typeof rawReq.workspaceId === 'string' && rawReq.workspaceId.trim()
        ? rawReq.workspaceId.trim()
        : null;
    const cwd =
      typeof rawReq.cwd === 'string' && rawReq.cwd.trim() ? rawReq.cwd.trim() : null;

    this.clearState();
    this.#bindingId = bindingId;
    this.#workerToken = workerSecret;
    this.#pairedWorkspaceId = workspaceId;
    this.#pairedCwd = cwd;

    return {
      ok: true,
      action: 'set_pairing',
      data: {
        paired: true,
        bindingId,
      },
    };
  }

  async #handleGetContext(rawReq: Record<string, unknown>): Promise<PluginRpcResponse> {
    if (
      (rawReq.workspaceId !== undefined && typeof rawReq.workspaceId !== 'string') ||
      (rawReq.cwd !== undefined && typeof rawReq.cwd !== 'string')
    ) {
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'INVALID_REQUEST',
          message: 'workspaceId and cwd must be strings when provided',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    const capabilities = this.getCapabilities();
    const workspace = await this.#readCurrentWorkspace(capabilities);
    const workspaceKey = this.#buildWorkspaceKey(workspace);

    if (
      (typeof rawReq.workspaceId === 'string' &&
        workspace &&
        rawReq.workspaceId !== workspace.id) ||
      (typeof rawReq.cwd === 'string' && workspace && rawReq.cwd !== workspace.cwd)
    ) {
      this.clearState();
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'PROJECT_MISMATCH',
          message: 'Requested workspace does not match current Orca workspace; state cleared.',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: false,
          capabilities,
          workspace,
        },
      };
    }

    if (
      this.#lastWorkspaceKey !== null &&
      workspaceKey !== null &&
      workspaceKey !== this.#lastWorkspaceKey
    ) {
      this.clearState();
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'PROJECT_CHANGED',
          message: 'Workspace switched; previous pairing and cached state were cleared.',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: false,
          capabilities,
          workspace,
        },
      };
    }

    if (
      workspace &&
      ((this.#pairedWorkspaceId && workspace.id !== this.#pairedWorkspaceId) ||
        (this.#pairedCwd && workspace.cwd !== this.#pairedCwd))
    ) {
      this.clearState();
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'PROJECT_MISMATCH',
          message: 'Current Orca workspace does not match paired workspace; state cleared.',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: false,
          capabilities,
          workspace,
        },
      };
    }

    if (!this.#workerToken || !this.#bindingId) {
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'UNPAIRED',
          message: 'Worker is not paired. Generate a workspace pairing in MultiHarness Web console.',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: false,
          capabilities,
          workspace,
        },
      };
    }

    if (workspaceKey !== null) {
      this.#lastWorkspaceKey = workspaceKey;
    }

    let agents: OrcaAgentInfo[] = [];
    if (
      capabilities.workspaceScopedAgentsSupported &&
      capabilities.permissions.agentRead &&
      workspace?.id
    ) {
      try {
        agents = await this.#hostApi.agents.list(workspace.id);
      } catch {
        agents = [];
      }
    }

    let sessions: OrcaSessionSummary[] = [];
    if (
      capabilities.historySessionsSupported &&
      capabilities.permissions.historyRead &&
      workspace?.id &&
      this.#hostApi.agent
    ) {
      try {
        sessions = await this.#hostApi.agent.listSessions(workspace.id);
      } catch {
        sessions = [];
      }
    }

    const contextUrl = new URL('/api/orca-plugin/v1/context', this.#hubOrigin);
    if (contextUrl.search !== '') {
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'HUB_ERROR',
          message: 'Invalid Hub context URL configuration',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    let res: Response;
    try {
      res = await this.#fetchImpl(contextUrl.toString(), {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.#workerToken}`,
        },
      });
    } catch (err) {
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'HUB_UNREACHABLE',
          message: err instanceof Error ? err.message : 'Unable to reach local MultiHarness Hub',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: this.isPaired(),
          capabilities,
          workspace,
        },
      };
    }

    if (res.status === 401 || res.status === 403) {
      this.clearState();
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'UNAUTHORIZED',
          message: 'Worker pairing expired, revoked, or rejected for this workspace.',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: false,
          capabilities,
          workspace,
        },
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'HUB_ERROR',
          message: `Hub returned HTTP ${res.status}`,
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: this.isPaired(),
          capabilities,
          workspace,
        },
      };
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'HUB_ERROR',
          message: 'Hub returned invalid JSON context',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: this.isPaired(),
          capabilities,
          workspace,
        },
      };
    }

    if (!isValidContextPayload(payload)) {
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'HUB_ERROR',
          message: 'Hub context payload failed schema check',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: this.isPaired(),
          capabilities,
          workspace,
        },
      };
    }

    if (payload.bindingId !== this.#bindingId) {
      this.clearState();
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'BINDING_MISMATCH',
          message: 'Hub context bindingId does not match active pairing; state cleared.',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: false,
          capabilities,
          workspace,
        },
      };
    }

    if (!validateSafeWebUrl(payload.webUrl)) {
      return {
        ok: false,
        action: 'get_context',
        error: {
          code: 'UNSAFE_WEB_URL',
          message: 'Hub returned an unsafe webUrl',
          fallbackWebUrl: this.#webFallbackUrl,
        },
        meta: {
          paired: this.isPaired(),
          capabilities,
          workspace,
        },
      };
    }

    this.#cachedContext = payload;
    return {
      ok: true,
      action: 'get_context',
      data: {
        paired: true,
        context: payload,
        capabilities,
        workspace,
        agents,
        sessions,
      },
    };
  }

  async #handleCreateDraft(rawReq: Record<string, unknown>): Promise<PluginRpcResponse> {
    if (!this.#workerToken || !this.#bindingId) {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'UNPAIRED',
          message: 'Worker is not paired. Pair workspace in MultiHarness Web console first.',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    const title = typeof rawReq.title === 'string' ? rawReq.title.trim() : '';
    const prompt = typeof rawReq.prompt === 'string' ? rawReq.prompt.trim() : '';
    if (!title || title.length > 200) {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'INVALID_REQUEST',
          message: 'Draft title must be 1 to 200 characters',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }
    if (!prompt || prompt.length > 20_000) {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'INVALID_REQUEST',
          message: 'Draft prompt must be 1 to 20000 characters',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    if (this.#cachedContext && !this.#cachedContext.allowDrafts) {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'DRAFTS_DISABLED',
          message: 'Draft creation is disabled for this workspace.',
          fallbackWebUrl: this.#cachedContext.webUrl || this.#webFallbackUrl,
        },
      };
    }

    const draftsUrl = new URL('/api/orca-plugin/v1/drafts', this.#hubOrigin);
    let res: Response;
    try {
      res = await this.#fetchImpl(draftsUrl.toString(), {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.#workerToken}`,
        },
        body: JSON.stringify({
          bindingId: this.#bindingId,
          title,
          prompt,
        }),
      });
    } catch (err) {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'HUB_UNREACHABLE',
          message: err instanceof Error ? err.message : 'Unable to reach local MultiHarness Hub',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    if (res.status === 401 || res.status === 403) {
      if (res.status === 401) {
        this.clearState();
      }
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: res.status === 401 ? 'UNAUTHORIZED' : 'DRAFTS_DISABLED',
          message:
            res.status === 401
              ? 'Worker pairing expired or revoked.'
              : 'Draft creation rejected by Hub.',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'HUB_ERROR',
          message: `Hub returned HTTP ${res.status}`,
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'HUB_ERROR',
          message: 'Hub returned invalid JSON for draft creation',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    if (
      !isPlainRecord(payload) ||
      typeof payload.draftId !== 'string' ||
      !payload.draftId.trim() ||
      typeof payload.webUrl !== 'string' ||
      !payload.webUrl.trim()
    ) {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'HUB_ERROR',
          message: 'Hub draft response missing draftId or webUrl',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    const draftId = payload.draftId.trim();
    const webUrl = payload.webUrl.trim();
    if (!isSafeDraftWebUrl(webUrl, draftId, prompt, this.#workerToken)) {
      return {
        ok: false,
        action: 'create_draft',
        error: {
          code: 'UNSAFE_WEB_URL',
          message: 'Refused draft webUrl containing sensitive content or missing draftId',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    return {
      ok: true,
      action: 'create_draft',
      data: {
        draftId,
        webUrl,
      },
    };
  }

  async #handleLocateWorkspace(rawReq: Record<string, unknown>): Promise<PluginRpcResponse> {
    if (rawReq.userInitiated !== true) {
      return {
        ok: false,
        action: 'locate_workspace',
        error: {
          code: 'USER_GESTURE_REQUIRED',
          message: 'workspace.open can only run on an explicit user click',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    const cwd = typeof rawReq.cwd === 'string' ? rawReq.cwd.trim() : '';
    if (!cwd || cwd.includes('\0')) {
      return {
        ok: false,
        action: 'locate_workspace',
        error: {
          code: 'INVALID_REQUEST',
          message: 'cwd must be a valid non-empty path',
          fallbackWebUrl: this.#webFallbackUrl,
        },
      };
    }

    if (!this.#hasPermission('workspace:write')) {
      return {
        ok: true,
        action: 'locate_workspace',
        data: {
          located: false,
          cwd,
          reason: 'PERMISSION_DENIED',
          manualHint: `缺少 workspace:write 权限，请在 Orca 中手动打开目录：${cwd}`,
        },
      };
    }

    try {
      await this.#hostApi.workspace.open(cwd);
      return {
        ok: true,
        action: 'locate_workspace',
        data: {
          located: true,
          cwd,
        },
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'workspace.open failed';
      return {
        ok: true,
        action: 'locate_workspace',
        data: {
          located: false,
          cwd,
          reason: 'PERMISSION_DENIED',
          manualHint: `无法自动定位（${detail}），请在 Orca 中手动打开目录：${cwd}`,
        },
      };
    }
  }
}
