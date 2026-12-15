import type {
  OrcaAgentInfo,
  OrcaHostApi,
  OrcaHostEventName,
  OrcaHostEventPayloads,
  OrcaPermission,
  OrcaSessionSummary,
  OrcaWorkspaceInfo,
} from './types.js';
import { compareSemver } from './worker.js';

export interface MockHostCallRecord {
  method:
    | 'host.has'
    | 'workspace.readContext'
    | 'workspace.list'
    | 'workspace.open'
    | 'agents.list'
    | 'agent.listSessions';
  args: unknown[];
  allowed: boolean;
  timestamp: string;
}

export interface MockOrcaHostOptions {
  apiVersion?: string;
  grantedPermissions?: Iterable<OrcaPermission>;
  workspaces?: OrcaWorkspaceInfo[];
  activeWorkspaceId?: string | null;
  agents?: OrcaAgentInfo[];
  sessions?: OrcaSessionSummary[];
}

export interface MockOrcaHost extends OrcaHostApi {
  setApiVersion(version: string): void;
  setPermissions(permissions: Iterable<OrcaPermission>): void;
  grantPermission(permission: OrcaPermission): void;
  revokePermission(permission: OrcaPermission): void;
  setWorkspaces(workspaces: OrcaWorkspaceInfo[]): void;
  switchWorkspace(workspaceIdOrInfo: string | OrcaWorkspaceInfo | null): void;
  setAgents(agents: OrcaAgentInfo[]): void;
  setSessions(sessions: OrcaSessionSummary[]): void;
  emit<K extends OrcaHostEventName>(event: K, payload: OrcaHostEventPayloads[K]): void;
  getCallLog(): MockHostCallRecord[];
  clearCallLog(): void;
}

export function createMockOrcaHost(opts: MockOrcaHostOptions = {}): MockOrcaHost {
  let currentApiVersion = opts.apiVersion ?? '1.10.0';
  let permissions = new Set<OrcaPermission>(
    opts.grantedPermissions ?? ['workspace:read', 'agent:read'],
  );
  let workspaces: OrcaWorkspaceInfo[] = (opts.workspaces ?? []).map((w) => ({ ...w }));
  let activeWorkspaceId: string | null =
    opts.activeWorkspaceId !== undefined
      ? opts.activeWorkspaceId
      : (workspaces[0]?.id ?? null);
  let agents: OrcaAgentInfo[] = (opts.agents ?? []).map((a) => ({ ...a }));
  let sessions: OrcaSessionSummary[] = (opts.sessions ?? []).map((s) => ({ ...s }));

  const callLog: MockHostCallRecord[] = [];
  const listeners = new Map<
    OrcaHostEventName,
    Set<(payload: OrcaHostEventPayloads[OrcaHostEventName]) => void>
  >();

  const record = (
    method: MockHostCallRecord['method'],
    args: unknown[],
    allowed: boolean,
  ): void => {
    callLog.push({
      method,
      args,
      allowed,
      timestamp: new Date().toISOString(),
    });
  };

  const emit = <K extends OrcaHostEventName>(
    event: K,
    payload: OrcaHostEventPayloads[K],
  ): void => {
    const handlers = listeners.get(event);
    if (!handlers) return;
    for (const handler of Array.from(handlers)) {
      handler(payload);
    }
  };

  const getActiveWorkspace = (): OrcaWorkspaceInfo | null => {
    if (!activeWorkspaceId) return null;
    const found = workspaces.find((w) => w.id === activeWorkspaceId);
    return found ? { ...found } : null;
  };

  return {
    get api() {
      return { version: currentApiVersion };
    },
    get apiVersion() {
      return currentApiVersion;
    },
    host: {
      has(capability: OrcaPermission | string): boolean {
        const granted = permissions.has(capability as OrcaPermission);
        record('host.has', [capability], granted);
        return granted;
      },
    },
    workspace: {
      async readContext(): Promise<OrcaWorkspaceInfo | null> {
        const allowed = permissions.has('workspace:read');
        record('workspace.readContext', [], allowed);
        if (!allowed) {
          throw new Error('Permission denied: workspace:read');
        }
        return getActiveWorkspace();
      },
      async list(): Promise<OrcaWorkspaceInfo[]> {
        const allowed = permissions.has('workspace:read');
        record('workspace.list', [], allowed);
        if (!allowed) {
          throw new Error('Permission denied: workspace:read');
        }
        return workspaces.map((w) => ({ ...w }));
      },
      async open(cwd: string): Promise<void> {
        const allowed = permissions.has('workspace:write');
        record('workspace.open', [cwd], allowed);
        if (!allowed) {
          throw new Error('Permission denied: workspace:write');
        }
      },
    },
    agents: {
      async list(workspaceId?: string): Promise<OrcaAgentInfo[]> {
        const hasPerm = permissions.has('agent:read');
        const versionOk =
          workspaceId === undefined ||
          compareSemver(currentApiVersion, '1.10.0') >= 0;
        const allowed = hasPerm && versionOk;
        record('agents.list', [workspaceId], allowed);
        if (!hasPerm) {
          throw new Error('Permission denied: agent:read');
        }
        if (!versionOk) {
          throw new Error(
            `agents.list(workspaceId) requires Host API >= 1.10.0 (current: ${currentApiVersion})`,
          );
        }
        const filtered =
          workspaceId !== undefined
            ? agents.filter((a) => a.workspaceId === workspaceId)
            : agents;
        return filtered.map((a) => ({ ...a }));
      },
    },
    agent: {
      async listSessions(workspaceId?: string): Promise<OrcaSessionSummary[]> {
        const hasPerm = permissions.has('history:read');
        const versionOk = compareSemver(currentApiVersion, '1.9.0') >= 0;
        const allowed = hasPerm && versionOk;
        record('agent.listSessions', [workspaceId], allowed);
        if (!versionOk) {
          throw new Error(
            `agent.listSessions requires Host API >= 1.9.0 (current: ${currentApiVersion})`,
          );
        }
        if (!hasPerm) {
          throw new Error('Permission denied: history:read');
        }
        const filtered =
          workspaceId !== undefined
            ? sessions.filter((s) => s.workspaceId === workspaceId)
            : sessions;
        return filtered.map((s) => ({ ...s }));
      },
    },
    events: {
      on<K extends OrcaHostEventName>(
        event: K,
        handler: (payload: OrcaHostEventPayloads[K]) => void,
      ): () => void {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        const wrapped = handler as (payload: OrcaHostEventPayloads[OrcaHostEventName]) => void;
        set.add(wrapped);
        return () => {
          set?.delete(wrapped);
        };
      },
    },
    setApiVersion(version: string): void {
      currentApiVersion = version;
    },
    setPermissions(nextPermissions: Iterable<OrcaPermission>): void {
      permissions = new Set(nextPermissions);
      emit('permissions:changed', { permissions: Array.from(permissions) });
    },
    grantPermission(permission: OrcaPermission): void {
      permissions.add(permission);
      emit('permissions:changed', { permissions: Array.from(permissions) });
    },
    revokePermission(permission: OrcaPermission): void {
      permissions.delete(permission);
      emit('permissions:changed', { permissions: Array.from(permissions) });
    },
    setWorkspaces(nextWorkspaces: OrcaWorkspaceInfo[]): void {
      workspaces = nextWorkspaces.map((w) => ({ ...w }));
    },
    switchWorkspace(workspaceIdOrInfo: string | OrcaWorkspaceInfo | null): void {
      if (workspaceIdOrInfo === null) {
        activeWorkspaceId = null;
        emit('workspace:changed', { workspace: null });
        return;
      }
      if (typeof workspaceIdOrInfo === 'string') {
        activeWorkspaceId = workspaceIdOrInfo;
        emit('workspace:changed', { workspace: getActiveWorkspace() });
        return;
      }
      const exists = workspaces.some((w) => w.id === workspaceIdOrInfo.id);
      if (!exists) {
        workspaces.push({ ...workspaceIdOrInfo });
      }
      activeWorkspaceId = workspaceIdOrInfo.id;
      emit('workspace:changed', { workspace: { ...workspaceIdOrInfo } });
    },
    setAgents(nextAgents: OrcaAgentInfo[]): void {
      agents = nextAgents.map((a) => ({ ...a }));
      emit('agents:changed', { agents: agents.map((a) => ({ ...a })) });
    },
    setSessions(nextSessions: OrcaSessionSummary[]): void {
      sessions = nextSessions.map((s) => ({ ...s }));
    },
    emit,
    getCallLog(): MockHostCallRecord[] {
      return callLog.map((entry) => ({ ...entry, args: [...entry.args] }));
    },
    clearCallLog(): void {
      callLog.length = 0;
    },
  };
}
