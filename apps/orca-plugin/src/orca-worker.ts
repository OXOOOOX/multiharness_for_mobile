import type { JsonValue, Disposable } from 'orca';
import type { OrcaWorkerApi } from 'orca/worker';
import type {
  OrcaAgentInfo,
  OrcaHostApi,
  OrcaHostEventName,
  OrcaHostEventPayloads,
  OrcaPermission,
  OrcaSessionSummary,
  OrcaWorkspaceInfo,
} from './types.js';
import { OrcaPluginWorker } from './worker.js';

type OrcaListWorkspaceRow = {
  id: string;
  name: string;
  path: string;
  branch?: string | null;
  hostId?: string | null;
  projectId?: string | null;
};

type OrcaReadContextRow = {
  workspaceId?: string;
  branch: string;
  displayName: string;
};

type OrcaAgentRow = {
  terminalId: string | null;
  title: string | null;
  agent: string | null;
  state: string;
};

type OrcaSessionRow = {
  sessionId: string;
  agent: string;
  title: string;
  workspaceId: string | null;
  updatedAt: number;
};

function createHostAdapter(orca: OrcaWorkerApi): OrcaHostApi {
  const apiVersion = `${orca.api.major}.${orca.api.minor}.0`;
  const hasCap = (cap: OrcaPermission | string): boolean =>
    orca.grantedCapabilities.includes(String(cap));

  const listWorkspaces = async (): Promise<OrcaWorkspaceInfo[]> => {
    if (!hasCap('workspace:read') || !orca.host.has('workspace.list')) {
      return [];
    }
    try {
      const res = (await orca.host.call('workspace.list')) as { workspaces?: OrcaListWorkspaceRow[] };
      return (res.workspaces ?? []).map(w => ({
        id: w.id,
        name: w.name,
        cwd: w.path,
        ...(w.branch ? { branch: w.branch } : {}),
        ...(w.hostId ? { hostId: w.hostId } : {}),
        ...(w.projectId ? { repoId: w.projectId } : {}),
      }));
    } catch {
      return [];
    }
  };

  return {
    api: { version: apiVersion },
    apiVersion,
    host: {
      has: capability => hasCap(capability),
    },
    workspace: {
      readContext: async () => {
        if (!hasCap('workspace:read') || !orca.host.has('workspace.readContext')) {
          return null;
        }
        try {
          const ctx = (await orca.host.call('workspace.readContext')) as OrcaReadContextRow | null;
          if (!ctx) return null;
          const workspaces = await listWorkspaces();
          const matched = ctx.workspaceId
            ? workspaces.find(w => w.id === ctx.workspaceId)
            : workspaces.find(w => w.name === ctx.displayName && w.branch === ctx.branch);
          if (matched) return matched;
          return {
            id: ctx.workspaceId ?? ctx.displayName,
            name: ctx.displayName,
            cwd: '',
            branch: ctx.branch,
          };
        } catch {
          return null;
        }
      },
      list: listWorkspaces,
      open: async cwd => {
        if (!orca.host.has('workspace.open')) {
          throw new Error('当前 Orca 版本不支持自动定位工作区。');
        }
        const workspaces = await listWorkspaces();
        const match = workspaces.find(w => w.cwd === cwd);
        if (!match) {
          throw new Error(`未在 Orca 工作区列表中找到目录：${cwd}`);
        }
        await orca.host.call('workspace.open', { workspaceId: match.id });
      },
    },
    agents: {
      list: async workspaceId => {
        if (!hasCap('agent:read') || !orca.host.has('agents.list')) {
          return [];
        }
        try {
          const res = (await orca.host.call(
            'agents.list',
            workspaceId ? { workspaceId } : undefined,
          )) as { agents?: OrcaAgentRow[] };
          return (res.agents ?? []).map(a => ({
            id: a.terminalId ?? a.title ?? 'agent',
            ...(workspaceId ? { workspaceId } : {}),
            name: a.title ?? a.agent ?? 'Agent',
            status: a.state,
            ...(a.agent ? { agentType: a.agent } : {}),
          }));
        } catch {
          return [];
        }
      },
    },
    agent: {
      listSessions: async workspaceId => {
        if (!hasCap('history:read') || !orca.host.has('agent.listSessions')) {
          return [];
        }
        try {
          const res = (await orca.host.call(
            'agent.listSessions',
            workspaceId ? { workspaceId } : undefined,
          )) as { sessions?: OrcaSessionRow[] };
          return (res.sessions ?? []).map(s => ({
            id: s.sessionId,
            ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}),
            title: s.title,
            updatedAt: new Date(s.updatedAt).toISOString(),
          }));
        } catch {
          return [];
        }
      },
    },
    events: {
      on: <K extends OrcaHostEventName>(
        event: K,
        handler: (payload: OrcaHostEventPayloads[K]) => void,
      ) => {
        if (event !== 'workspace:changed') return undefined;
        try {
          const sub = orca.events.on('workspace.changed', payload => {
            const data = payload as { context?: OrcaReadContextRow | null } | null;
            const ctx = data?.context;
            const info: OrcaWorkspaceInfo | null = ctx
              ? {
                  id: ctx.workspaceId ?? ctx.displayName,
                  name: ctx.displayName,
                  cwd: '',
                  branch: ctx.branch,
                }
              : null;
            (handler as (p: OrcaHostEventPayloads['workspace:changed']) => void)({ workspace: info });
          });
          return () => sub.dispose();
        } catch {
          return undefined;
        }
      },
    },
  };
}

let activeWorker: OrcaPluginWorker | null = null;
const activeSubscriptions: Disposable[] = [];

export default function activate(orca: OrcaWorkerApi): void {
  deactivate();
  const hostApi = createHostAdapter(orca);
  const worker = new OrcaPluginWorker({ hostApi });
  worker.start();
  activeWorker = worker;

  const rpcHandler = async (input: JsonValue | undefined) =>
    (await worker.handlePanelRequest(input)) as unknown as JsonValue;

  activeSubscriptions.push(orca.panels.handle('multiharness.rpc', rpcHandler));
  for (const action of ['get_context', 'create_draft', 'locate_workspace', 'set_pairing', 'clear_state'] as const) {
    activeSubscriptions.push(
      orca.panels.handle(action, async input => {
        const base =
          input && typeof input === 'object' && !Array.isArray(input)
            ? (input as Record<string, unknown>)
            : {};
        return (await worker.handlePanelRequest({ ...base, action })) as unknown as JsonValue;
      }),
    );
  }
}

export function deactivate(): void {
  while (activeSubscriptions.length > 0) {
    activeSubscriptions.pop()?.dispose();
  }
  activeWorker?.stop();
  activeWorker = null;
}
