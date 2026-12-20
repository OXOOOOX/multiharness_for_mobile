import type { SessionSummary } from './harness.js';

export type ProjectAccessMode = 'readonly' | 'approval_required' | 'workspace_write' | 'native_default';

/** An explicit link between directories. It never grants filesystem access. */
export interface ProjectDirectory {
  hostId: string;
  cwd: string;
  /** Optional relative subdirectories/paths within cwd to narrow agent search scope. */
  focusPaths?: string[];
  /** Optional relative paths within cwd that agents should avoid reading or modifying. */
  excludePaths?: string[];
  /** Optional per-host access override; defaults to ProjectGroup.accessMode. */
  accessMode?: ProjectAccessMode;
}

export interface ProjectGroup {
  id: string;
  name: string;
  members: ProjectDirectory[];
  revision: number;
  isDefault?: boolean;
  note?: string;
  accessMode?: ProjectAccessMode;
}

export type EditProjectGroup =
  | {
      action: 'save';
      name: string;
      members: ProjectDirectory[];
      id?: string;
      revision?: number;
      isDefault?: boolean;
      note?: string;
      accessMode?: ProjectAccessMode;
    }
  | { action: 'forget'; id: string; revision: number };

export function directoryKey({ hostId, cwd }: ProjectDirectory): string {
  // Keep case-sensitive paths distinct. Windows agents report drive letters or UNC paths.
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(cwd);
  const normalized = windows ? cwd.replace(/\\/g, '/').toLowerCase() : cwd;
  return JSON.stringify([hostId, normalized.replace(/\/+$/, '') || '/']);
}

type DiscoveredSession = ProjectDirectory & Pick<SessionSummary, 'harness' | 'remoteAgentId'>
  & { externalSessionId: string; accountScope?: string };

/** A linked native/gateway session replaces its discovery. CLI sessions own a separate identity. */
export function projectSessionKey(row: SessionSummary | DiscoveredSession): string {
  const session = 'sessionId' in row ? row : undefined;
  if (session && (!session.externalSessionId || (!session.native && session.harness !== 'harness_remote'))) {
    return JSON.stringify([session.hostId, session.harness, session.sessionId]);
  }
  const dir = directoryKey({ hostId: row.hostId, cwd: session?.worktreePath || row.cwd });
  return row.accountScope
    ? JSON.stringify([dir, row.harness, row.remoteAgentId ?? '', row.accountScope, row.externalSessionId])
    : JSON.stringify([dir, row.harness, row.remoteAgentId ?? '', row.externalSessionId]);
}

export interface SavedSuggestion extends ProjectDirectory {
  id: string;
  text: string;
  source: string;
  rowKey?: string;
  createdAt: string;
}

export type EditSuggestion = { action: 'save'; item: Omit<SavedSuggestion, 'id' | 'createdAt'> }
  | { action: 'remove'; id: string };
