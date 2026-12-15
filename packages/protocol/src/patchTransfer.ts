export interface PatchHunk {
  hunkId: string;
  header: string;
  content: string;
  additions: number;
  deletions: number;
}

export interface PatchFileEntry {
  path: string;
  kind: 'commit' | 'staged' | 'unstaged' | 'untracked';
  change: 'added' | 'modified' | 'deleted';
  sizeBytes: number;
  blocked: boolean;
  blockReason?: string;
  patch?: string;
  newContent?: string;
  hunks?: PatchHunk[];
  selected?: boolean;
}

export interface PatchPreviewRequest {
  sourceHostId: string;
  sourceCwd: string;
  targetHostId: string;
  targetCwd: string;
  includeUntracked?: string[];
}

export interface PatchPreviewResponse {
  sourceHostId: string;
  sourceCwd: string;
  sourceBranch?: string;
  sourceHead: string;
  targetHostId: string;
  targetCwd: string;
  targetBranch?: string;
  targetHead: string;
  baseCommit: string;
  files: PatchFileEntry[];
  excludedCount: number;
  truncated: boolean;
  canApply: boolean;
  warnings: string[];
}

export interface PatchSelectionItem {
  path: string;
  hunkIds?: string[];
}

export interface PatchTransferRequest {
  requestId: string;
  sourceHostId: string;
  sourceCwd: string;
  targetHostId: string;
  targetCwd: string;
  baseCommit: string;
  sourceHead: string;
  selected: PatchSelectionItem[];
  includeUntracked?: string[];
  expiresAt?: string;
}

export interface PatchApplyResult {
  transferId: string;
  requestId: string;
  status: 'applied' | 'conflict' | 'drifted' | 'rejected' | 'failed';
  worktreePath?: string;
  branchName?: string;
  baseCommit: string;
  appliedFiles: string[];
  contentDigest: string;
  error?: string;
}

export interface PatchTransferRecord {
  transferId: string;
  requestId: string;
  sourceHostId: string;
  sourceCwd: string;
  targetHostId: string;
  targetCwd: string;
  baseCommit: string;
  sourceHead: string;
  contentDigest: string;
  selectedPaths: string[];
  approvalId?: string;
  status: 'awaiting_approval' | 'denied' | 'applying' | 'applied' | 'conflict' | 'drifted' | 'rejected' | 'failed' | 'cleaned';
  worktreePath?: string;
  branchName?: string;
  appliedFiles: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface PatchCleanupRequest {
  transferId: string;
}
