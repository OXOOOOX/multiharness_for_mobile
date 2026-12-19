import {
  directoryKey,
  projectSessionKey,
  type AntigravitySurface,
  type AntigravityThreadState,
  type AssistantKind,
  type HostInfo,
  type NativeEntry,
  type OrcaAgentObservation,
  type OrcaBinding,
  type OrcaStatusResponse,
  type ProjectDirectory,
  type ProjectGroup,
  type ProjectResponse,
  type ProjectWorktree,
  type SessionSummary,
  type SourceKind,
} from '@multiharness/protocol';

export interface Checkout extends ProjectDirectory {
  key: string;
  dirs: ProjectDirectory[];
  repo?: ProjectResponse;
  tree?: ProjectWorktree;
  error?: string;
  branch?: string;
}

export interface Project {
  key: string;
  name: string;
  group?: ProjectGroup;
  members: ProjectDirectory[];
  checkouts: Checkout[];
}

export type Inspection = { info?: ProjectResponse; error?: string };
export const leaf = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd;
export const here = (d: ProjectDirectory, cwd = d.cwd) => ({ hostId: d.hostId, cwd });

export function uniqueDirs(dirs: ProjectDirectory[]) {
  return Array.from(new Map(dirs.map(d => [directoryKey(d), here(d)])).values());
}

export function antigravitySurfaceLabel(surface: AntigravitySurface): string {
  switch (surface) {
    case 'antigravity_desktop':
      return 'Desktop';
    case 'antigravity_ide':
      return 'IDE';
    case 'antigravity_cli':
      return 'CLI';
    case 'gemini_cli':
      return 'Gemini CLI';
  }
}

// Reconcile folder hints, CLI isolation paths, and worktrees discovered by Git.
// Never infer a shared project across devices from a name or branch.
export function collectProjects(
  dirs: ProjectDirectory[],
  groups: ProjectGroup[],
  sessions: SessionSummary[],
  inspections: Map<string, Inspection>,
): Project[] {
  const projects = new Map<string, Project>();
  const roots = new Map<string, ProjectDirectory>();
  const checkoutPaths = new Map<string, ProjectDirectory>();
  const repos = new Map<string, ProjectResponse>();
  for (const d of dirs) {
    const git = inspections.get(directoryKey(d))?.info;
    if (!git) continue;
    const root = here(d, git.root);
    roots.set(directoryKey(d), root);
    checkoutPaths.set(directoryKey(d), here(d, git.cwd));
    if (git.git) repos.set(directoryKey(root), git);
    for (const tree of git.worktrees) roots.set(directoryKey(here(d, tree.path)), root);
  }
  const rootOf = (d: ProjectDirectory) => roots.get(directoryKey(d)) ?? here(d);
  for (const s of sessions) {
    if (s.worktreePath) roots.set(directoryKey(here(s, s.worktreePath)), rootOf(s));
  }
  const links = new Map<string, ProjectGroup>();
  for (const group of groups) {
    for (const m of group.members) links.set(directoryKey(rootOf(m)), group);
  }
  for (const dir of dirs) {
    const root = rootOf(dir);
    const rootKey = directoryKey(root);
    const group = links.get(rootKey);
    const key = group?.id ?? rootKey;
    let project = projects.get(key);
    if (!project) {
      project = { key, group, name: group?.name || leaf(root.cwd), members: [], checkouts: [] };
      projects.set(key, project);
    }
    const repo = repos.get(rootKey);
    const add = (path: ProjectDirectory, tree?: ProjectWorktree, branch?: string) => {
      const ck = directoryKey(path);
      let checkout = project.checkouts.find(c => c.key === ck);
      if (!checkout) {
        checkout = {
          ...here(path),
          key: ck,
          dirs: [here(path)],
          repo,
          tree,
          branch: tree?.branch ?? branch,
          error: inspections.get(ck)?.error,
        };
        project.checkouts.push(checkout);
      } else if (!checkout.tree && !checkout.branch && branch) {
        // An offline worktree can appear before its owning CLI session.
        checkout.branch = branch;
      }
      return checkout;
    };
    if (!project.members.some(d => directoryKey(d) === rootKey)) {
      project.members.push(root);
      for (const tree of repo?.worktrees ?? []) add(here(root, tree.path), tree);
    }
    const path = checkoutPaths.get(directoryKey(dir)) ?? dir;
    const checkout = add(path);
    if (directoryKey(path) !== directoryKey(dir)) checkout.dirs = uniqueDirs([...checkout.dirs, dir]);
    for (const s of sessions) {
      if (s.worktreePath && directoryKey(s) === directoryKey(dir)) {
        add(here(s, s.worktreePath), undefined, s.branchName);
      }
    }
  }
  return [...projects.values()].sort((a, b) => Number(Boolean(b.group)) - Number(Boolean(a.group)));
}

export interface Source extends ProjectDirectory {
  harness: AssistantKind | 'harness_remote';
  remoteAgentId?: string;
}

export interface Discovered extends Source, NativeEntry {
  stale?: boolean;
}

export type ProjectRowType = '原生' | 'CLI' | '网关' | 'Antigravity' | 'Orca';

export interface ProjectRow extends ProjectDirectory {
  key: string;
  checkout: Checkout;
  title: string;
  type: ProjectRowType;
  harness: SessionSummary['harness'];
  remoteAgentId?: string;
  externalSessionId?: string;
  accountScope?: string;
  sourceKind?: SourceKind;
  surface?: AntigravitySurface;
  isImportCopy?: boolean;
  importedFromId?: string;
  updatedAt?: string;
  stale?: boolean;
  session?: SessionSummary;
  antigravityThread?: AntigravityThreadState;
  orcaObservation?: OrcaAgentObservation;
  orcaBinding?: OrcaBinding;
}

export function sourcesFor(hosts: HostInfo[], workspaces: Checkout[]): Source[] {
  return uniqueDirs(workspaces.flatMap(w => w.dirs)).flatMap(d => {
    const host = hosts.find(h => h.hostId === d.hostId && h.online);
    if (!host) return [];
    const sources: Source[] = [];
    for (const h of host.harnesses) {
      if (h.acp && (h.kind === 'codex' || h.kind === 'deepseek' || (h.kind === 'gemini' && h.available) || (h.kind === 'antigravity' && h.available))) {
        sources.push({ ...d, harness: h.kind });
      }
    }
    for (const agent of host.harnessRemoteAgents ?? []) {
      sources.push({ ...d, harness: 'harness_remote', remoteAgentId: agent.id });
    }
    return sources;
  });
}

export interface ProjectRowsOptions {
  antigravityThreads?: AntigravityThreadState[];
  orcaStatus?: OrcaStatusResponse | null;
}

export function projectRows(
  workspaces: Checkout[],
  sessions: SessionSummary[],
  entries: Discovered[],
  options: ProjectRowsOptions = {},
): ProjectRow[] {
  const paths = new Map(workspaces.flatMap(w => w.dirs.map(d => [directoryKey(d), w] as const)));
  const rows = new Map<string, ProjectRow>();

  for (const d of entries) {
    const checkout = paths.get(directoryKey(d));
    if (!checkout) continue;
    const key = projectSessionKey({
      hostId: d.hostId,
      cwd: d.cwd,
      harness: d.harness,
      remoteAgentId: d.remoteAgentId,
      externalSessionId: d.externalSessionId,
      accountScope: d.accountScope,
    });
    rows.set(key, {
      ...d,
      key,
      checkout,
      type: d.remoteAgentId ? '网关' : '原生',
      sourceKind: d.sourceKind,
      accountScope: d.accountScope,
      stale: d.stale,
    });
  }

  for (const s of sessions) {
    // Hidden background subtasks belong to ExecutionPlan cards, never main session list.
    if (s.role === 'background_subtask') continue;
    const path = here(s, s.worktreePath || s.cwd);
    const checkout = paths.get(directoryKey(path));
    if (!checkout) continue;
    const type: ProjectRowType = s.sourceKind?.startsWith('antigravity')
      ? 'Antigravity'
      : s.sourceKind === 'orca'
        ? 'Orca'
        : s.native
          ? '原生'
          : s.harness === 'harness_remote'
            ? '网关'
            : 'CLI';
    const key = projectSessionKey(s);
    rows.set(key, {
      ...path,
      key,
      type,
      checkout,
      session: s,
      title: s.title,
      updatedAt: s.updatedAt,
      harness: s.harness,
      remoteAgentId: s.remoteAgentId,
      externalSessionId: s.externalSessionId,
      accountScope: s.accountScope,
      sourceKind: s.sourceKind,
      stale: s.native?.observationMode === 'offline',
    });
  }

  // Antigravity threads: keep surfaces (Desktop / IDE / CLI / Gemini CLI) and accounts strictly isolated.
  // Never conflate imported CLI copies with Desktop originals.
  for (const t of options.antigravityThreads ?? []) {
    const dir = { hostId: t.hostId, cwd: t.workspaceCwd };
    const checkout = paths.get(directoryKey(dir));
    if (!checkout) continue;
    const scopedAccount = `${t.surface}:${t.accountScope}`;
    const key = projectSessionKey({
      hostId: t.hostId,
      cwd: t.workspaceCwd,
      harness: 'gemini',
      accountScope: scopedAccount,
      externalSessionId: t.conversationId,
    });
    rows.set(key, {
      ...dir,
      key,
      checkout,
      title: t.title || 'Antigravity 对话',
      type: 'Antigravity',
      harness: 'gemini',
      externalSessionId: t.conversationId,
      accountScope: t.accountScope,
      sourceKind: t.surface,
      surface: t.surface,
      isImportCopy: t.isImportCopy,
      importedFromId: t.importedFromId,
      updatedAt: t.lastEventAt || t.lastSuccessAt,
      stale: t.observationMode === 'offline' || Boolean(t.gapReason),
      antigravityThread: t,
    });
  }

  // Orca read-only bound observations (whitelisted metadata only; isolated per connection/account/host).
  const orca = options.orcaStatus;
  if (orca?.enabled) {
    const activeBindings = orca.bindings.filter(b => b.status !== 'revoked');
    for (const binding of activeBindings) {
      const dir = { hostId: binding.mhHostId, cwd: binding.realCwd };
      const checkout = paths.get(directoryKey(dir));
      if (!checkout) continue;
      for (const obs of orca.observations) {
        if (obs.connectionId !== binding.connectionId || obs.orcaHostId !== binding.orcaHostId) continue;
        if (binding.instanceId && obs.instanceId && binding.instanceId !== obs.instanceId) continue;
        const scopedAccount = `${orca.connection.accountScope}:${binding.connectionId}:${obs.orcaHostId}`;
        const key = projectSessionKey({
          hostId: binding.mhHostId,
          cwd: binding.realCwd,
          harness: 'codex',
          accountScope: scopedAccount,
          externalSessionId: obs.orcaSessionId,
        });
        rows.set(key, {
          ...dir,
          key,
          checkout,
          title: obs.displayName || obs.orcaSessionId,
          type: 'Orca',
          harness: 'codex',
          externalSessionId: obs.orcaSessionId,
          accountScope: orca.connection.accountScope,
          sourceKind: 'orca',
          updatedAt: obs.observedAt,
          stale: Boolean(obs.stale || binding.status === 'stale' || orca.connection.status === 'stale'),
          orcaObservation: obs,
          orcaBinding: binding,
        });
      }
    }
  }

  const time = (r: ProjectRow) => Date.parse(r.updatedAt ?? '') || 0;
  return [...rows.values()].sort((a, b) => time(b) - time(a));
}
