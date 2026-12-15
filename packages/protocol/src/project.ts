export interface ProjectRequest {
  hostId: string;
  cwd: string;
  action: 'inspect' | 'create' | 'switch' | 'remove' | 'diff';
  branch?: string;
  /** HEAD, a local branch, or a remote-tracking branch already present locally. */
  base?: string;
  /** Check out an existing local branch in a new worktree. */
  existing?: boolean;
  worktreePath?: string;
}

export interface ProjectBranch {
  name: string;
  remote: boolean;
  commit: string;
  updatedAt: string;
  worktreePath?: string;
}

export interface ProjectWorktree {
  path: string;
  branch?: string;
  commit: string;
  dirty: boolean;
  managed: boolean;
  locked: boolean;
  manager?: 'hub' | 'orca' | 'external' | 'unknown';
  instanceId?: string;
  externalBusy?: boolean;
  busyReason?: string;
}

export interface ProjectResponse {
  git: boolean;
  /** Primary checkout, or the directory itself for non-Git projects. */
  root: string;
  /** Selected checkout, including the new tree after creation. */
  cwd: string;
  branch?: string;
  branches: ProjectBranch[];
  worktrees: ProjectWorktree[];
  /** Tracked changes from HEAD, or from the merge base with the selected branch. */
  diff?: string;
  truncated?: boolean;
}
