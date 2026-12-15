import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACTS_PER_MESSAGE,
  type PatchApplyResult,
  type PatchFileEntry,
  type PatchHunk,
  type PatchPreviewRequest,
  type PatchPreviewResponse,
  type PatchTransferRecord,
  type PatchTransferRequest,
} from '@multiharness/protocol';
import { resolveExecutable } from '../adapters/base.js';
import type { SqliteStore } from '../store/sqliteStore.js';
import type { ApprovalGate } from './approvalGate.js';

const exec = promisify(execFile);
let gitBinaryPromise: Promise<string | null> | undefined;

const BLOCKED_EXACT_NAMES = new Set([
  'credentials.json',
  'identity.json',
  'tokens.json',
  '.npmrc',
  '.netrc',
]);

const KIND_ORDER: Record<string, number> = {
  commit: 0,
  staged: 1,
  unstaged: 2,
  untracked: 3,
};

export type PatchHostAction = 'inspect' | 'has_commit' | 'merge_base' | 'preview_local';

export interface PatchApplyFilePayload {
  path: string;
  kind: string;
  change: string;
  patch?: string;
  newContent?: string;
}

export interface PatchApplyPayload {
  transferId: string;
  requestId: string;
  cwd: string;
  baseCommit: string;
  contentDigest: string;
  files: PatchApplyFilePayload[];
}

export interface LocalPatchPreview {
  cwd: string;
  branch?: string;
  headCommit: string;
  baseCommit: string;
  files: PatchFileEntry[];
  excludedCount: number;
  truncated: boolean;
  canApply: boolean;
  warnings: string[];
}

export interface PatchTransferManagerOptions {
  dispatchApply?: (record: PatchTransferRecord, payload: PatchApplyPayload) => Promise<PatchApplyResult>;
  onUpdate?: (record: PatchTransferRecord) => void;
}

function nowIso(): string {
  return new Date().toISOString();
}

function within(root: string, target: string): boolean {
  if (process.platform === 'win32') {
    if (path.win32.parse(root).root.toLowerCase() !== path.win32.parse(target).root.toLowerCase()) {
      return false;
    }
  }
  const rel = path.relative(root, target);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalValue(entry);
    }
    return out;
  }
  return value;
}

function sha256Json(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalValue(value))).digest('hex');
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
  };
}

async function resolveGitBinary(): Promise<string> {
  const binary = await (gitBinaryPromise ??= resolveExecutable([process.platform === 'win32' ? 'git.exe' : 'git']));
  if (!binary) throw Object.assign(new Error('未安装 Git。'), { code: 'ENOENT' });
  return binary;
}

async function runGit(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): Promise<string> {
  const binary = await resolveGitBinary();
  const fullArgs = [
    '--no-pager',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false',
    ...args,
  ];
  const { stdout } = await exec(binary, fullArgs, {
    cwd,
    windowsHide: true,
    timeout: 15_000,
    maxBuffer,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
  });
  return stdout;
}

async function runGitWithStdin(cwd: string, args: string[], input: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const binary = await resolveGitBinary();
  const fullArgs = [
    '--no-pager',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false',
    ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(binary, fullArgs, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sanitizedGitEnv(),
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, 15_000);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(input, 'utf8');
  });
}

async function isGitIgnored(cwd: string, relPath: string): Promise<boolean> {
  const binary = await resolveGitBinary();
  return new Promise(resolve => {
    const child = spawn(binary, [
      '--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      'check-ignore', '-q', '--no-index', '--', relPath,
    ], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
      env: sanitizedGitEnv(),
    });
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
  });
}

function normalizeRelPath(raw: string): string | null {
  if (!raw || typeof raw !== 'string' || /[\0\r\n]/.test(raw)) return null;
  const slash = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!slash || slash.startsWith('/') || /^[a-z]:/i.test(slash)) return null;
  const parts = slash.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) return null;
  return parts.join('/');
}

function checkBlockedPattern(relPath: string): string | undefined {
  const parts = relPath.split('/');
  if (parts.includes('.git')) return '禁止传输 .git 目录文件。';
  if (parts.includes('node_modules')) return '禁止传输 node_modules 目录文件。';
  const base = parts[parts.length - 1].toLowerCase();
  if (base.startsWith('.env')) return '禁止传输 .env 环境配置文件。';
  if (BLOCKED_EXACT_NAMES.has(base)) return `禁止传输敏感凭据文件（${parts[parts.length - 1]}）。`;
  if (/\.(pem|key|p12|pfx)$/i.test(base) || /^(id_rsa|id_ed25519|id_ecdsa|id_dsa)($|\.)/i.test(base)) {
    return `禁止传输密钥文件（${parts[parts.length - 1]}）。`;
  }
  return undefined;
}

function hasSymlinkSegment(root: string, relPath: string): boolean {
  let current = root;
  for (const seg of relPath.split('/')) {
    current = path.join(current, seg);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

function ensureSafeParentDir(worktreeRoot: string, relPath: string): string {
  const parts = relPath.split('/');
  let current = worktreeRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`目标目录包含符号链接或非目录路径：${relPath}`);
      }
    } else {
      fs.mkdirSync(current, { mode: 0o755 });
    }
    const real = fs.realpathSync.native(current);
    if (!within(worktreeRoot, real)) {
      throw new Error(`目标路径越出工作区根目录：${relPath}`);
    }
  }
  const dest = path.join(worktreeRoot, ...parts);
  const destStat = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (destStat?.isSymbolicLink()) {
    throw new Error(`目标文件为符号链接，禁止写入：${relPath}`);
  }
  const realParent = fs.realpathSync.native(path.dirname(dest));
  if (!within(worktreeRoot, realParent)) {
    throw new Error(`目标文件路径越出工作区根目录：${relPath}`);
  }
  return dest;
}

function parseDiffHunks(diffText: string, kind: string, filePath: string): { header: string; hunks: PatchHunk[] } {
  const lines = diffText.split('\n');
  const headerLines: string[] = [];
  const rawHunks: Array<{ header: string; lines: string[] }> = [];
  let current: { header: string; lines: string[] } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Preserve final newline semantics: split('\n') yields trailing '' after final \n.
    if (i === lines.length - 1 && line === '') continue;
    if (line.startsWith('@@ ')) {
      current = { header: line, lines: [line] };
      rawHunks.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      headerLines.push(line);
    }
  }

  const header = headerLines.length ? headerLines.join('\n') + '\n' : '';
  const hunks: PatchHunk[] = rawHunks.map((hunk, index) => {
    let additions = 0;
    let deletions = 0;
    for (let i = 1; i < hunk.lines.length; i++) {
      const l = hunk.lines[i];
      if (l.startsWith('+') && !l.startsWith('+++')) additions++;
      else if (l.startsWith('-') && !l.startsWith('---')) deletions++;
    }
    const content = hunk.lines.join('\n') + '\n';
    const digest = crypto.createHash('sha256')
      .update(`${kind}\0${filePath}\0${index}\0${content}`)
      .digest('hex')
      .slice(0, 8);
    return {
      hunkId: `h_${index}_${digest}`,
      header: hunk.header,
      content,
      additions,
      deletions,
    };
  });
  return { header, hunks };
}

function buildPatchFromSelectedHunks(
  fullPatch: string,
  selectedIds: Set<string>,
  kind: string,
  filePath: string,
): { patch: string; matchedIds: string[] } {
  const { header, hunks } = parseDiffHunks(fullPatch, kind, filePath);
  const matchedIds: string[] = [];
  const selectedContents: string[] = [];
  let delta = 0;

  for (const hunk of hunks) {
    if (!selectedIds.has(hunk.hunkId)) continue;
    matchedIds.push(hunk.hunkId);
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(hunk.header);
    if (match) {
      const oldStart = Number(match[1]);
      const oldCountStr = match[2] !== undefined ? `,${match[2]}` : '';
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      const newCountStr = match[4] !== undefined ? `,${match[4]}` : '';
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;
      const suffix = match[5] ?? '';
      const adjustedNewStart = oldCount === 0 && oldStart === 0 ? 0 : oldStart + delta;
      delta += newCount - oldCount;
      const bodyStart = hunk.content.indexOf('\n');
      const body = bodyStart >= 0 ? hunk.content.slice(bodyStart) : '\n';
      selectedContents.push(`@@ -${oldStart}${oldCountStr} +${adjustedNewStart}${newCountStr} @@${suffix}${body}`);
    } else {
      selectedContents.push(hunk.content);
    }
  }
  return {
    patch: selectedContents.length > 0 ? header + selectedContents.join('') : '',
    matchedIds,
  };
}

function isBinaryDiff(diffText: string): boolean {
  return /(?:^|\n)GIT binary patch(?:\r?\n|$)/.test(diffText) ||
    /(?:^|\n)Binary files .+ differ(?:\r?\n|$)/.test(diffText);
}

function validateCommitRef(commit: string): string {
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit.trim())) {
    throw new Error('无效的 Git 提交哈希。');
  }
  return commit.trim();
}

function mapGitStatus(code: string): PatchFileEntry['change'] {
  if (code.startsWith('A')) return 'added';
  if (code.startsWith('D')) return 'deleted';
  return 'modified';
}

function parseNameStatusZ(output: string): Array<{ status: string; path: string }> {
  const parts = output.split('\0');
  const items: Array<{ status: string; path: string }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const filePath = parts[i + 1];
    if (status && filePath) items.push({ status, path: filePath });
  }
  return items;
}

export class PatchTransferManager {
  private readonly previewCache = new Map<string, PatchPreviewResponse>();
  private readonly localPreviewCache = new Map<string, LocalPatchPreview>();
  private readonly pendingPayloads = new Map<string, PatchApplyPayload>();
  private readonly listeners = new Set<(record: PatchTransferRecord) => void>();

  constructor(
    private readonly store?: SqliteStore,
    private readonly root?: string,
    private readonly options?: PatchTransferManagerOptions,
  ) {}

  onTransferUpdate(listener: (record: PatchTransferRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(record: PatchTransferRecord): void {
    this.store?.savePatchTransfer(record);
    this.options?.onUpdate?.(record);
    for (const listener of this.listeners) {
      listener(record);
    }
  }

  private directory(raw: string): string {
    if (!raw || typeof raw !== 'string' || /[\0\r\n]/.test(raw) || !path.isAbsolute(raw)) {
      throw new Error('请选择有效的绝对目录路径。');
    }
    if (process.platform === 'win32' && !/^[a-z]:[\\/]|^\\\\/i.test(raw)) {
      throw new Error('请选择有效的绝对目录路径。');
    }
    const normalized = path.normalize(raw);
    if (!fs.statSync(normalized, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('目标目录不存在。');
    }
    const resolved = fs.realpathSync.native(normalized);
    if (this.root) {
      const resolvedRoot = fs.realpathSync.native(path.normalize(this.root));
      if (!within(resolvedRoot, resolved)) {
        throw new Error('目录超出允许的根目录范围。');
      }
    }
    return resolved;
  }

  private async inspectCheckout(cwd: string): Promise<{ top: string; common: string; gitDir: string; options: string[] }> {
    const resolved = this.directory(cwd);
    const info = await runGit(resolved, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'])
      .catch(() => undefined);
    if (!info) throw new Error('指定目录不是 Git 工作区。');
    const lines = info.split(/\r?\n/);
    if (lines.length < 3) throw new Error('Git 目录格式无效。');
    const [top, common, gitDir] = lines.slice(0, 3).map(dir => this.directory(dir));
    if (fs.lstatSync(path.join(common, 'worktrees'), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Git 工作区管理目录不能是符号链接。');
    }
    const keys = await runGit(top, ['config', '--null', '--list', '--name-only', '--includes']);
    const options = keys.split('\0')
      .filter(key => /^filter\..+\.(clean|smudge|process)$/i.test(key))
      .flatMap(key => ['-c', key + '=']);
    return { top, common, gitDir, options };
  }

  async handleLocalAction(cwd: string, action: PatchHostAction, extra: Record<string, unknown> = {}): Promise<unknown> {
    if (action === 'inspect') {
      const repo = await this.inspectCheckout(cwd);
      const headCommit = (await runGit(repo.top, ['rev-parse', '--verify', 'HEAD'])).trim();
      const branch = await runGit(repo.top, ['symbolic-ref', '--short', '-q', 'HEAD'])
        .then(s => s.trim() || undefined)
        .catch(() => undefined);
      return { cwd: repo.top, headCommit, branch };
    }
    if (action === 'has_commit') {
      const repo = await this.inspectCheckout(cwd);
      const commit = validateCommitRef(String(extra.commit ?? ''));
      const exists = await runGit(repo.top, ['cat-file', '-e', `${commit}^{commit}`])
        .then(() => true)
        .catch(() => false);
      return { exists };
    }
    if (action === 'merge_base') {
      const repo = await this.inspectCheckout(cwd);
      const commitA = validateCommitRef(String(extra.commitA ?? ''));
      const commitB = validateCommitRef(String(extra.commitB ?? ''));
      const baseCommit = await runGit(repo.top, ['merge-base', commitA, commitB])
        .then(s => s.trim() || undefined)
        .catch(() => undefined);
      return { baseCommit };
    }
    if (action === 'preview_local') {
      const baseCommit = typeof extra.baseCommit === 'string' ? extra.baseCommit : undefined;
      const includeUntracked = Array.isArray(extra.includeUntracked)
        ? extra.includeUntracked.filter((x): x is string => typeof x === 'string')
        : undefined;
      return this.previewLocal(cwd, baseCommit, includeUntracked);
    }
    throw new Error(`未知补丁主机操作：${String(action)}`);
  }

  async previewLocal(cwd: string, baseCommit?: string, includeUntracked?: string[]): Promise<LocalPatchPreview> {
    const repo = await this.inspectCheckout(cwd);
    const headCommit = (await runGit(repo.top, ['rev-parse', '--verify', 'HEAD'])
      .catch(() => { throw new Error('仓库尚无初始提交，无法生成补丁。'); })).trim();
    const branch = await runGit(repo.top, ['symbolic-ref', '--short', '-q', 'HEAD'])
      .then(s => s.trim() || undefined)
      .catch(() => undefined);

    let resolvedBase = headCommit;
    if (baseCommit !== undefined) {
      const candidate = validateCommitRef(baseCommit);
      resolvedBase = (await runGit(repo.top, ['rev-parse', '--verify', `${candidate}^{commit}`])
        .catch(() => { throw new Error('指定的基准提交不存在于源仓库。'); })).trim();
    }

    const files: PatchFileEntry[] = [];
    const warnings: string[] = [];
    let truncated = false;
    let oversized = false;

    const inspectDiffEntry = async (
      kind: 'commit' | 'staged' | 'unstaged',
      status: string,
      rawPath: string,
    ): Promise<void> => {
      const relPath = normalizeRelPath(rawPath);
      if (!relPath) {
        files.push({
          path: rawPath,
          kind,
          change: mapGitStatus(status),
          sizeBytes: 0,
          blocked: true,
          blockReason: '文件路径越出工作区或包含非法字符。',
        });
        return;
      }

      const change = mapGitStatus(status);
      const patternReason = checkBlockedPattern(relPath);
      if (patternReason) {
        files.push({ path: relPath, kind, change, sizeBytes: 0, blocked: true, blockReason: patternReason });
        return;
      }
      if (!within(repo.top, path.resolve(repo.top, relPath))) {
        files.push({ path: relPath, kind, change, sizeBytes: 0, blocked: true, blockReason: '文件路径越出工作区根目录。' });
        return;
      }
      if (hasSymlinkSegment(repo.top, relPath)) {
        files.push({ path: relPath, kind, change, sizeBytes: 0, blocked: true, blockReason: '不支持传输符号链接。' });
        return;
      }
      if (await isGitIgnored(repo.top, relPath)) {
        files.push({ path: relPath, kind, change, sizeBytes: 0, blocked: true, blockReason: '被 .gitignore 忽略的文件禁止传输。' });
        return;
      }

      const diffArgs = [
        ...repo.options,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--no-renames',
      ];
      if (kind === 'commit') diffArgs.push(resolvedBase, headCommit);
      else if (kind === 'staged') diffArgs.push('--cached');
      diffArgs.push('--', relPath);

      let diffText = '';
      try {
        diffText = await runGit(repo.top, diffArgs, MAX_ARTIFACT_BYTES + 65_536);
      } catch (err) {
        const failure = err as { code?: string };
        if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          oversized = true;
          truncated = true;
          warnings.push(`文件 ${relPath} 的补丁超过 1 MiB 上限，已禁止传输。`);
          files.push({
            path: relPath,
            kind,
            change,
            sizeBytes: MAX_ARTIFACT_BYTES + 1,
            blocked: true,
            blockReason: '单个文件或补丁超过 1 MiB 限制。',
          });
          return;
        }
        throw err;
      }

      if (/(?:^|\n)(?:new|old) file mode 120000(?:\r?\n|$)/.test(diffText)) {
        files.push({ path: relPath, kind, change, sizeBytes: 0, blocked: true, blockReason: '不支持传输符号链接。' });
        return;
      }
      if (isBinaryDiff(diffText)) {
        files.push({ path: relPath, kind, change, sizeBytes: 0, blocked: true, blockReason: '二进制文件不支持补丁传输。' });
        return;
      }

      const sizeBytes = Buffer.byteLength(diffText, 'utf8');
      if (sizeBytes > MAX_ARTIFACT_BYTES) {
        oversized = true;
        truncated = true;
        warnings.push(`文件 ${relPath} 的补丁大小（${sizeBytes} B）超过 1 MiB 上限，已禁止直接应用。`);
        files.push({
          path: relPath,
          kind,
          change,
          sizeBytes,
          blocked: true,
          blockReason: '单个文件或补丁超过 1 MiB 限制。',
        });
        return;
      }

      const { hunks } = parseDiffHunks(diffText, kind, relPath);
      files.push({
        path: relPath,
        kind,
        change,
        sizeBytes,
        blocked: false,
        patch: diffText,
        hunks,
      });
    };

    if (resolvedBase !== headCommit) {
      const commitList = await runGit(repo.top, [
        ...repo.options, 'diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-renames',
        resolvedBase, headCommit, '--',
      ]);
      for (const item of parseNameStatusZ(commitList)) {
        await inspectDiffEntry('commit', item.status, item.path);
      }
    }

    const stagedList = await runGit(repo.top, [
      ...repo.options, 'diff', '--cached', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', '--',
    ]);
    for (const item of parseNameStatusZ(stagedList)) {
      await inspectDiffEntry('staged', item.status, item.path);
    }

    const unstagedList = await runGit(repo.top, [
      ...repo.options, 'diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', '--',
    ]);
    for (const item of parseNameStatusZ(unstagedList)) {
      await inspectDiffEntry('unstaged', item.status, item.path);
    }

    if (includeUntracked && includeUntracked.length > 0) {
      const seenUntracked = new Set<string>();
      for (const rawPath of includeUntracked) {
        const relPath = normalizeRelPath(rawPath);
        if (!relPath) {
          files.push({
            path: String(rawPath),
            kind: 'untracked',
            change: 'added',
            sizeBytes: 0,
            blocked: true,
            blockReason: '未跟踪文件路径越出工作区或包含非法字符。',
          });
          continue;
        }
        if (seenUntracked.has(relPath)) continue;
        seenUntracked.add(relPath);

        const patternReason = checkBlockedPattern(relPath);
        if (patternReason) {
          files.push({ path: relPath, kind: 'untracked', change: 'added', sizeBytes: 0, blocked: true, blockReason: patternReason });
          continue;
        }
        if (hasSymlinkSegment(repo.top, relPath)) {
          files.push({ path: relPath, kind: 'untracked', change: 'added', sizeBytes: 0, blocked: true, blockReason: '不支持传输符号链接。' });
          continue;
        }
        const absPath = path.resolve(repo.top, relPath);
        if (!within(repo.top, absPath)) {
          files.push({ path: relPath, kind: 'untracked', change: 'added', sizeBytes: 0, blocked: true, blockReason: '文件路径越出工作区根目录。' });
          continue;
        }
        const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
        if (!stat || !stat.isFile()) {
          files.push({ path: relPath, kind: 'untracked', change: 'added', sizeBytes: 0, blocked: true, blockReason: '指定的未跟踪文件不存在或不是普通文件。' });
          continue;
        }
        const realFile = fs.realpathSync.native(absPath);
        if (!within(repo.top, realFile)) {
          files.push({ path: relPath, kind: 'untracked', change: 'added', sizeBytes: 0, blocked: true, blockReason: '文件路径越出工作区根目录。' });
          continue;
        }
        if (await isGitIgnored(repo.top, relPath)) {
          files.push({ path: relPath, kind: 'untracked', change: 'added', sizeBytes: 0, blocked: true, blockReason: '被 .gitignore 忽略的文件禁止传输。' });
          continue;
        }
        if (stat.size > MAX_ARTIFACT_BYTES) {
          oversized = true;
          truncated = true;
          warnings.push(`未跟踪文件 ${relPath} 大小（${stat.size} B）超过 1 MiB 上限，已禁止直接应用。`);
          files.push({
            path: relPath,
            kind: 'untracked',
            change: 'added',
            sizeBytes: stat.size,
            blocked: true,
            blockReason: '单个文件或补丁超过 1 MiB 限制。',
          });
          continue;
        }
        const rawBuf = fs.readFileSync(realFile);
        if (rawBuf.includes(0)) {
          files.push({ path: relPath, kind: 'untracked', change: 'added', sizeBytes: rawBuf.length, blocked: true, blockReason: '二进制文件不支持补丁传输。' });
          continue;
        }
        files.push({
          path: relPath,
          kind: 'untracked',
          change: 'added',
          sizeBytes: rawBuf.length,
          blocked: false,
          newContent: rawBuf.toString('utf8'),
        });
      }
    }

    const excludedCount = files.filter(f => f.blocked).length;
    const unblockedPaths = new Set(files.filter(f => !f.blocked).map(f => f.path));
    if (unblockedPaths.size > MAX_ARTIFACTS_PER_MESSAGE) {
      truncated = true;
      warnings.push(`可传输变更文件数量（${unblockedPaths.size} 个）超过单次上限（${MAX_ARTIFACTS_PER_MESSAGE} 个），请分批或减少选择。`);
    }
    if (excludedCount > 0) {
      warnings.push(`已自动屏蔽 ${excludedCount} 个敏感、被忽略、超限或受限路径文件。`);
    }
    const canApply = !oversized &&
      !truncated &&
      unblockedPaths.size > 0 &&
      unblockedPaths.size <= MAX_ARTIFACTS_PER_MESSAGE;

    const preview: LocalPatchPreview = {
      cwd: repo.top,
      branch,
      headCommit,
      baseCommit: resolvedBase,
      files,
      excludedCount,
      truncated,
      canApply,
      warnings,
    };
    this.localPreviewCache.set(`${repo.top}\0${resolvedBase}\0${headCommit}`, preview);
    return preview;
  }

  async previewCrossHost(
    req: PatchPreviewRequest,
    fetchHost: (hostId: string, cwd: string, action: PatchHostAction, extra?: Record<string, unknown>) => Promise<unknown>,
  ): Promise<PatchPreviewResponse> {
    if (!req.sourceHostId || !req.sourceCwd || !req.targetHostId || !req.targetCwd) {
      throw new Error('请指定完整的源主机、源目录、目标主机和目标目录。');
    }
    const sourceInspect = await fetchHost(req.sourceHostId, req.sourceCwd, 'inspect') as {
      cwd?: string;
      headCommit: string;
      branch?: string;
    };
    const targetInspect = await fetchHost(req.targetHostId, req.targetCwd, 'inspect') as {
      cwd?: string;
      headCommit: string;
      branch?: string;
    };
    const sourceHead = validateCommitRef(sourceInspect.headCommit);
    const targetHead = validateCommitRef(targetInspect.headCommit);

    let baseCommit: string | undefined;
    const targetOnSource = await fetchHost(req.sourceHostId, req.sourceCwd, 'has_commit', { commit: targetHead }) as { exists: boolean };
    if (targetOnSource?.exists) {
      const mb = await fetchHost(req.sourceHostId, req.sourceCwd, 'merge_base', {
        commitA: sourceHead,
        commitB: targetHead,
      }) as { baseCommit?: string };
      if (mb?.baseCommit) {
        const candidate = validateCommitRef(mb.baseCommit);
        const onTarget = await fetchHost(req.targetHostId, req.targetCwd, 'has_commit', { commit: candidate }) as { exists: boolean };
        if (onTarget?.exists) baseCommit = candidate;
      }
    } else {
      const sourceOnTarget = await fetchHost(req.targetHostId, req.targetCwd, 'has_commit', { commit: sourceHead }) as { exists: boolean };
      if (sourceOnTarget?.exists) {
        const mb = await fetchHost(req.targetHostId, req.targetCwd, 'merge_base', {
          commitA: targetHead,
          commitB: sourceHead,
        }) as { baseCommit?: string };
        if (mb?.baseCommit) {
          const candidate = validateCommitRef(mb.baseCommit);
          const onSource = await fetchHost(req.sourceHostId, req.sourceCwd, 'has_commit', { commit: candidate }) as { exists: boolean };
          if (onSource?.exists) baseCommit = candidate;
        }
      }
    }

    if (!baseCommit) {
      throw new Error('源端与目标端仓库不存在可验证的共同基准提交（baseCommit），拒绝预览与补丁传输。');
    }

    const local = await fetchHost(req.sourceHostId, req.sourceCwd, 'preview_local', {
      baseCommit,
      includeUntracked: req.includeUntracked,
    }) as LocalPatchPreview;

    const files = Array.isArray(local.files) ? local.files : [];
    const warnings = [...(local.warnings ?? [])];
    const unblockedPaths = new Set(files.filter(f => !f.blocked).map(f => f.path));
    const oversized = files.some(f => f.sizeBytes > MAX_ARTIFACT_BYTES);
    const truncated = Boolean(local.truncated) || oversized || unblockedPaths.size > MAX_ARTIFACTS_PER_MESSAGE;
    if (unblockedPaths.size > MAX_ARTIFACTS_PER_MESSAGE && !warnings.some(w => w.includes('超过单次上限'))) {
      warnings.push(`可传输变更文件数量（${unblockedPaths.size} 个）超过单次上限（${MAX_ARTIFACTS_PER_MESSAGE} 个），请分批或减少选择。`);
    }
    const excludedCount = files.filter(f => f.blocked).length;
    const canApply = !truncated && unblockedPaths.size > 0 && unblockedPaths.size <= MAX_ARTIFACTS_PER_MESSAGE;

    const response: PatchPreviewResponse = {
      sourceHostId: req.sourceHostId,
      sourceCwd: sourceInspect.cwd ?? req.sourceCwd,
      sourceBranch: sourceInspect.branch,
      sourceHead,
      targetHostId: req.targetHostId,
      targetCwd: targetInspect.cwd ?? req.targetCwd,
      targetBranch: targetInspect.branch,
      targetHead,
      baseCommit,
      files,
      excludedCount,
      truncated,
      canApply,
      warnings,
    };

    const cacheKey = `${req.sourceHostId}\0${req.sourceCwd}\0${req.targetHostId}\0${req.targetCwd}\0${baseCommit}\0${sourceHead}`;
    this.previewCache.set(cacheKey, response);
    const resolvedCacheKey = `${req.sourceHostId}\0${response.sourceCwd}\0${req.targetHostId}\0${response.targetCwd}\0${baseCommit}\0${sourceHead}`;
    this.previewCache.set(resolvedCacheKey, response);
    return response;
  }

  async requestTransfer(
    req: PatchTransferRequest,
    approvalGate: ApprovalGate,
    hubHostId: string,
    explicitPreview?: PatchPreviewResponse,
  ): Promise<PatchTransferRecord> {
    if (!this.store) throw new Error('PatchTransferManager 缺少持久化存储。');
    if (typeof req.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(req.requestId)) {
      throw new Error('无效的补丁传输 requestId。');
    }
    const baseCommit = validateCommitRef(req.baseCommit);
    const sourceHead = validateCommitRef(req.sourceHead);
    if (!Array.isArray(req.selected) || req.selected.length === 0 || req.selected.length > MAX_ARTIFACTS_PER_MESSAGE) {
      throw new Error(`单次传输必须选择 1 至 ${MAX_ARTIFACTS_PER_MESSAGE} 个文件。`);
    }
    if (req.expiresAt !== undefined && !Number.isFinite(Date.parse(req.expiresAt))) {
      throw new Error('无效的过期时间 expiresAt。');
    }

    let sourceFiles: PatchFileEntry[] | undefined;
    if (explicitPreview) {
      if (explicitPreview.baseCommit !== baseCommit || explicitPreview.sourceHead !== sourceHead) {
        throw new Error('预览的基准提交或源提交已变化，请重新预览。');
      }
      sourceFiles = explicitPreview.files;
    } else {
      const cacheKey = `${req.sourceHostId}\0${req.sourceCwd}\0${req.targetHostId}\0${req.targetCwd}\0${baseCommit}\0${sourceHead}`;
      const cached = this.previewCache.get(cacheKey);
      if (cached) {
        sourceFiles = cached.files;
      } else if (req.sourceHostId === hubHostId && fs.existsSync(req.sourceCwd)) {
        const local = await this.previewLocal(req.sourceCwd, baseCommit, req.includeUntracked);
        if (local.headCommit !== sourceHead) {
          throw new Error('源仓库 HEAD 已变化，请重新预览。');
        }
        sourceFiles = local.files;
      }
    }
    if (!sourceFiles) {
      throw new Error('未找到对应的补丁预览快照，请先执行预览。');
    }

    const applyFiles: PatchApplyFilePayload[] = [];
    const seenPaths = new Set<string>();
    const selectedPaths: string[] = [];

    for (const item of req.selected) {
      const relPath = normalizeRelPath(item.path);
      if (!relPath || seenPaths.has(relPath)) {
        throw new Error(`选择的补丁路径无效或重复：${item.path}`);
      }
      seenPaths.add(relPath);
      selectedPaths.push(relPath);

      const matches = sourceFiles
        .filter(f => f.path === relPath)
        .sort((a, b) => (KIND_ORDER[a.kind] ?? 99) - (KIND_ORDER[b.kind] ?? 99));
      if (matches.length === 0) {
        throw new Error(`所选文件不在补丁预览范围内：${relPath}`);
      }
      const blocked = matches.find(f => f.blocked);
      if (blocked) {
        throw new Error(blocked.blockReason || `文件 ${relPath} 被安全或体积策略拦截，禁止传输。`);
      }

      if (item.hunkIds && item.hunkIds.length > 0) {
        const requestedIds = new Set(item.hunkIds);
        const foundIds = new Set<string>();
        for (const entry of matches) {
          if (entry.kind === 'untracked' || !entry.patch) continue;
          const built = buildPatchFromSelectedHunks(entry.patch, requestedIds, entry.kind, entry.path);
          for (const id of built.matchedIds) foundIds.add(id);
          if (built.patch) {
            if (Buffer.byteLength(built.patch, 'utf8') > MAX_ARTIFACT_BYTES) {
              throw new Error(`文件 ${relPath} 的选中补丁超过 1 MiB 上限。`);
            }
            applyFiles.push({
              path: entry.path,
              kind: entry.kind,
              change: entry.change,
              patch: built.patch,
            });
          }
        }
        for (const id of requestedIds) {
          if (!foundIds.has(id)) {
            throw new Error(`所选 Hunk 不存在：${relPath} (${id})`);
          }
        }
      } else {
        for (const entry of matches) {
          const payloadSize = Buffer.byteLength(entry.patch ?? entry.newContent ?? '', 'utf8');
          if (payloadSize > MAX_ARTIFACT_BYTES) {
            throw new Error(`文件 ${relPath} 超过 1 MiB 上限。`);
          }
          applyFiles.push({
            path: entry.path,
            kind: entry.kind,
            change: entry.change,
            patch: entry.patch,
            newContent: entry.newContent,
          });
        }
      }
    }

    if (applyFiles.length === 0) {
      throw new Error('未选中任何有效的补丁内容。');
    }

    const contentDigest = sha256Json({
      sourceHostId: req.sourceHostId,
      sourceCwd: req.sourceCwd,
      targetHostId: req.targetHostId,
      targetCwd: req.targetCwd,
      baseCommit,
      sourceHead,
      files: applyFiles,
    });

    const existing = this.store.getPatchTransferByRequestId(req.requestId);
    if (existing) {
      if (existing.contentDigest !== contentDigest) {
        throw new Error('请求 ID 已用于另一份补丁传输。');
      }
      this.pendingPayloads.set(existing.transferId, {
        transferId: existing.transferId,
        requestId: existing.requestId,
        cwd: existing.targetCwd,
        baseCommit: existing.baseCommit,
        contentDigest: existing.contentDigest,
        files: applyFiles,
      });
      return existing;
    }

    const transferId = `pt_${crypto.randomUUID().slice(0, 12)}`;
    const now = nowIso();
    const expiresAt = req.expiresAt ?? new Date(Date.now() + 15 * 60_000).toISOString();
    const diffPreview = applyFiles
      .map(f => f.patch ?? `--- /dev/null\n+++ b/${f.path}\n${f.newContent ?? ''}`)
      .join('\n')
      .slice(0, 16_384);

    const applyPayload: PatchApplyPayload = {
      transferId,
      requestId: req.requestId,
      cwd: req.targetCwd,
      baseCommit,
      contentDigest,
      files: applyFiles,
    };
    this.pendingPayloads.set(transferId, applyPayload);

    const { approval, promise } = approvalGate.request({
      sessionId: transferId,
      address: { hostId: hubHostId, harness: 'codex', sessionId: transferId },
      title: `跨端补丁传输 → ${req.targetHostId}`,
      description: `将 ${selectedPaths.join(', ')} 从 ${req.sourceHostId} 传输至 ${req.targetHostId} 隔离工作区`,
      commandOrAction: `patch_transfer (${selectedPaths.length} 个文件) @ ${req.targetHostId}:${req.targetCwd}`,
      risk: 'medium',
      diffPreview,
      planDigest: contentDigest,
      expiresAt,
      scopeKind: 'patch_transfer',
      targetCommit: baseCommit,
      boundMeta: {
        transferId,
        requestId: req.requestId,
        sourceHostId: req.sourceHostId,
        targetHostId: req.targetHostId,
        baseCommit,
        contentDigest,
      },
    });

    const record: PatchTransferRecord = {
      transferId,
      requestId: req.requestId,
      sourceHostId: req.sourceHostId,
      sourceCwd: req.sourceCwd,
      targetHostId: req.targetHostId,
      targetCwd: req.targetCwd,
      baseCommit,
      sourceHead,
      contentDigest,
      selectedPaths,
      approvalId: approval.id,
      status: 'awaiting_approval',
      appliedFiles: [],
      createdAt: now,
      updatedAt: now,
      expiresAt,
    };
    this.emit(record);

    void promise.then(async ({ decision }) => {
      const latest = this.store?.getPatchTransfer(transferId) ?? record;
      if (latest.status !== 'awaiting_approval') return;
      if (decision === 'deny') {
        this.emit({ ...latest, status: 'denied', updatedAt: nowIso() });
        return;
      }
      try {
        approvalGate.verifyValidApproval(approval.id, contentDigest);
      } catch (err) {
        this.emit({
          ...latest,
          status: 'rejected',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: nowIso(),
        });
        return;
      }
      if (!this.options?.dispatchApply) return;
      const applying: PatchTransferRecord = { ...latest, status: 'applying', updatedAt: nowIso() };
      if (latest.targetHostId !== hubHostId) {
        this.emit(applying);
      }
      try {
        const result = await this.options.dispatchApply(applying, applyPayload);
        this.recordApplyResult(transferId, result);
      } catch (err) {
        const cur = this.store?.getPatchTransfer(transferId) ?? applying;
        this.emit({
          ...cur,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: nowIso(),
        });
      }
    }).catch(err => {
      const latest = this.store?.getPatchTransfer(transferId) ?? record;
      if (latest.status !== 'awaiting_approval') return;
      this.emit({
        ...latest,
        status: 'rejected',
        error: err instanceof Error ? err.message : String(err),
        updatedAt: nowIso(),
      });
    });

    return record;
  }

  getApplyPayload(transferId: string): PatchApplyPayload | undefined {
    return this.pendingPayloads.get(transferId);
  }

  recordApplyResult(transferId: string, result: PatchApplyResult): PatchTransferRecord | null {
    if (!this.store) return null;
    const current = this.store.getPatchTransfer(transferId);
    if (!current) return null;
    const next: PatchTransferRecord = {
      ...current,
      status: result.status,
      worktreePath: result.worktreePath,
      branchName: result.branchName,
      appliedFiles: result.appliedFiles,
      error: result.error,
      updatedAt: nowIso(),
    };
    this.emit(next);
    return next;
  }

  async applyOnTarget(payload: PatchApplyPayload): Promise<PatchApplyResult> {
    if (!this.store) throw new Error('PatchTransferManager 缺少持久化存储。');
    if (typeof payload.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(payload.requestId) ||
        typeof payload.transferId !== 'string' || !payload.transferId) {
      throw new Error('无效的补丁应用请求参数。');
    }
    const baseCommit = validateCommitRef(payload.baseCommit);

    const claim = this.store.withTransaction(() => {
      const existing = this.store!.getPatchTransferByRequestId(payload.requestId);
      if (existing && existing.status !== 'awaiting_approval') {
        return { claimed: false as const, existing };
      }
      if (existing && (existing.contentDigest !== payload.contentDigest || existing.baseCommit !== baseCommit)) {
        return { claimed: false as const, existing };
      }
      const now = nowIso();
      const record: PatchTransferRecord = existing
        ? { ...existing, status: 'applying', updatedAt: now }
        : {
            transferId: payload.transferId,
            requestId: payload.requestId,
            sourceHostId: '',
            sourceCwd: '',
            targetHostId: '',
            targetCwd: payload.cwd,
            baseCommit,
            sourceHead: baseCommit,
            contentDigest: payload.contentDigest,
            selectedPaths: Array.from(new Set(payload.files.map(f => f.path))),
            status: 'applying',
            appliedFiles: [],
            createdAt: now,
            updatedAt: now,
            expiresAt: now,
          };
      this.store!.savePatchTransfer(record);
      return { claimed: true as const, record };
    });

    if (!claim.claimed) {
      const existing = claim.existing;
      if (existing.contentDigest !== payload.contentDigest || existing.baseCommit !== baseCommit) {
        return {
          transferId: existing.transferId,
          requestId: payload.requestId,
          status: 'rejected',
          baseCommit,
          appliedFiles: [],
          contentDigest: payload.contentDigest,
          error: '请求 ID 已用于其他补丁内容或基准提交。',
        };
      }
      return {
        transferId: existing.transferId,
        requestId: existing.requestId,
        status: existing.status === 'applied' ? 'applied'
          : existing.status === 'conflict' ? 'conflict'
          : existing.status === 'drifted' ? 'drifted'
          : existing.status === 'rejected' ? 'rejected'
          : 'failed',
        worktreePath: existing.worktreePath,
        branchName: existing.branchName,
        baseCommit: existing.baseCommit,
        appliedFiles: existing.appliedFiles,
        contentDigest: existing.contentDigest,
        error: existing.error,
      };
    }

    const record = claim.record;
    const finish = (result: PatchApplyResult): PatchApplyResult => {
      this.store!.savePatchTransfer({
        ...record,
        status: result.status,
        worktreePath: result.worktreePath,
        branchName: result.branchName,
        appliedFiles: result.appliedFiles,
        error: result.error,
        updatedAt: nowIso(),
      });
      return result;
    };

    if (!Array.isArray(payload.files) || payload.files.length === 0) {
      return finish({
        transferId: payload.transferId,
        requestId: payload.requestId,
        status: 'rejected',
        baseCommit,
        appliedFiles: [],
        contentDigest: payload.contentDigest,
        error: '补丁文件列表为空。',
      });
    }

    const distinctPaths = new Set<string>();
    for (const file of payload.files) {
      const relPath = normalizeRelPath(file.path);
      if (!relPath) {
        return finish({
          transferId: payload.transferId,
          requestId: payload.requestId,
          status: 'rejected',
          baseCommit,
          appliedFiles: [],
          contentDigest: payload.contentDigest,
          error: `非法补丁路径：${file.path}`,
        });
      }
      const blocked = checkBlockedPattern(relPath);
      if (blocked) {
        return finish({
          transferId: payload.transferId,
          requestId: payload.requestId,
          status: 'rejected',
          baseCommit,
          appliedFiles: [],
          contentDigest: payload.contentDigest,
          error: blocked,
        });
      }
      const bytes = Buffer.byteLength(file.patch ?? file.newContent ?? '', 'utf8');
      if (bytes > MAX_ARTIFACT_BYTES) {
        return finish({
          transferId: payload.transferId,
          requestId: payload.requestId,
          status: 'rejected',
          baseCommit,
          appliedFiles: [],
          contentDigest: payload.contentDigest,
          error: `文件 ${relPath} 超过 1 MiB 限制。`,
        });
      }
      distinctPaths.add(relPath);
    }
    if (distinctPaths.size > MAX_ARTIFACTS_PER_MESSAGE) {
      return finish({
        transferId: payload.transferId,
        requestId: payload.requestId,
        status: 'rejected',
        baseCommit,
        appliedFiles: [],
        contentDigest: payload.contentDigest,
        error: `单次补丁不能超过 ${MAX_ARTIFACTS_PER_MESSAGE} 个文件。`,
      });
    }

    let repo: { top: string; common: string; gitDir: string; options: string[] };
    let targetCwd: string;
    try {
      targetCwd = this.directory(payload.cwd);
      repo = await this.inspectCheckout(targetCwd);
    } catch (err) {
      return finish({
        transferId: payload.transferId,
        requestId: payload.requestId,
        status: 'failed',
        baseCommit,
        appliedFiles: [],
        contentDigest: payload.contentDigest,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (repo.top !== targetCwd) {
      return finish({
        transferId: payload.transferId,
        requestId: payload.requestId,
        status: 'drifted',
        baseCommit,
        appliedFiles: [],
        contentDigest: payload.contentDigest,
        error: '目标路径与仓库根目录不匹配。',
      });
    }

    const resolvedBase = await runGit(repo.top, ['rev-parse', '--verify', `${baseCommit}^{commit}`])
      .then(s => s.trim())
      .catch(() => '');
    if (!resolvedBase) {
      return finish({
        transferId: payload.transferId,
        requestId: payload.requestId,
        status: 'drifted',
        baseCommit,
        appliedFiles: [],
        contentDigest: payload.contentDigest,
        error: '目标仓库不存在对应的基准提交，可能已发生基线漂移。',
      });
    }

    const parent = path.dirname(repo.top);
    let useCommon = false;
    if (this.root) {
      const resolvedRoot = fs.realpathSync.native(path.normalize(this.root));
      useCommon = !within(resolvedRoot, parent);
    }
    const worktreesDir = path.join(useCommon ? repo.common : parent, '.multiharness-worktrees');
    if (!fs.existsSync(worktreesDir)) {
      fs.mkdirSync(worktreesDir, { mode: 0o700 });
    }
    if (fs.lstatSync(worktreesDir).isSymbolicLink()) {
      return finish({
        transferId: payload.transferId,
        requestId: payload.requestId,
        status: 'failed',
        baseCommit: resolvedBase,
        appliedFiles: [],
        contentDigest: payload.contentDigest,
        error: '工作区存放目录不能是符号链接。',
      });
    }

    const worktreePath = fs.mkdtempSync(path.join(worktreesDir, 'mh-patch-'));
    const safeId = payload.transferId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'transfer';
    const branchName = `mh/patch-${safeId}-${crypto.randomUUID().slice(0, 6)}`;

    const cleanupTempWorktree = async () => {
      await runGit(repo.top, [...repo.options, 'worktree', 'remove', '--force', '--', worktreePath]).catch(() => {});
      if (fs.existsSync(worktreePath)) {
        fs.rmSync(worktreePath, { recursive: true, force: true });
      }
      await runGit(repo.top, ['worktree', 'prune']).catch(() => {});
      await runGit(repo.top, ['branch', '-D', branchName]).catch(() => {});
    };

    try {
      await runGit(repo.top, [...repo.options, 'worktree', 'add', '--no-track', '-b', branchName, '--', worktreePath, resolvedBase]);
      const realWorktree = fs.realpathSync.native(worktreePath);
      const ordered = [...payload.files].sort((a, b) => (KIND_ORDER[a.kind] ?? 99) - (KIND_ORDER[b.kind] ?? 99));
      const appliedPaths: string[] = [];

      for (const file of ordered) {
        const relPath = normalizeRelPath(file.path)!;
        if (hasSymlinkSegment(realWorktree, relPath)) {
          await cleanupTempWorktree();
          return finish({
            transferId: payload.transferId,
            requestId: payload.requestId,
            status: 'rejected',
            baseCommit: resolvedBase,
            appliedFiles: [],
            contentDigest: payload.contentDigest,
            error: `工作区目标路径包含符号链接：${relPath}`,
          });
        }

        if (file.patch !== undefined) {
          if (isBinaryDiff(file.patch)) {
            await cleanupTempWorktree();
            return finish({
              transferId: payload.transferId,
              requestId: payload.requestId,
              status: 'rejected',
              baseCommit: resolvedBase,
              appliedFiles: [],
              contentDigest: payload.contentDigest,
              error: `禁止应用二进制补丁：${relPath}`,
            });
          }
          const check = await runGitWithStdin(realWorktree, [...repo.options, 'apply', '--check', '-'], file.patch);
          if (check.code !== 0) {
            await cleanupTempWorktree();
            return finish({
              transferId: payload.transferId,
              requestId: payload.requestId,
              status: 'conflict',
              baseCommit: resolvedBase,
              appliedFiles: [],
              contentDigest: payload.contentDigest,
              error: `补丁检查冲突（${relPath}）：${check.stderr.trim() || 'git apply --check 失败'}`,
            });
          }
          const apply = await runGitWithStdin(realWorktree, [...repo.options, 'apply', '-'], file.patch);
          if (apply.code !== 0) {
            await cleanupTempWorktree();
            return finish({
              transferId: payload.transferId,
              requestId: payload.requestId,
              status: 'conflict',
              baseCommit: resolvedBase,
              appliedFiles: [],
              contentDigest: payload.contentDigest,
              error: `补丁应用失败（${relPath}）：${apply.stderr.trim() || 'git apply 失败'}`,
            });
          }
          if (!appliedPaths.includes(relPath)) appliedPaths.push(relPath);
        } else if (file.newContent !== undefined) {
          const dest = ensureSafeParentDir(realWorktree, relPath);
          if (fs.existsSync(dest)) {
            await cleanupTempWorktree();
            return finish({
              transferId: payload.transferId,
              requestId: payload.requestId,
              status: 'conflict',
              baseCommit: resolvedBase,
              appliedFiles: [],
              contentDigest: payload.contentDigest,
              error: `未跟踪文件已存在于目标工作区：${relPath}`,
            });
          }
          fs.writeFileSync(dest, file.newContent, 'utf8');
          if (!appliedPaths.includes(relPath)) appliedPaths.push(relPath);
        } else {
          await cleanupTempWorktree();
          return finish({
            transferId: payload.transferId,
            requestId: payload.requestId,
            status: 'rejected',
            baseCommit: resolvedBase,
            appliedFiles: [],
            contentDigest: payload.contentDigest,
            error: `文件 ${relPath} 缺少 patch 或 newContent。`,
          });
        }
      }

      // Verify SHA-256 of the applied state inside the isolated worktree.
      const stateHash = crypto.createHash('sha256');
      for (const relPath of [...appliedPaths].sort()) {
        const full = path.join(realWorktree, ...relPath.split('/'));
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (stat) {
          if (stat.isSymbolicLink() || !within(realWorktree, fs.realpathSync.native(full))) {
            throw new Error(`应用后检测到越界或符号链接路径：${relPath}`);
          }
          stateHash.update(relPath).update('\0').update(fs.readFileSync(full));
        } else {
          stateHash.update(relPath).update('\0<deleted>');
        }
      }
      stateHash.digest('hex');

      return finish({
        transferId: payload.transferId,
        requestId: payload.requestId,
        status: 'applied',
        worktreePath: realWorktree,
        branchName,
        baseCommit: resolvedBase,
        appliedFiles: appliedPaths,
        contentDigest: payload.contentDigest,
      });
    } catch (err) {
      await cleanupTempWorktree();
      return finish({
        transferId: payload.transferId,
        requestId: payload.requestId,
        status: 'failed',
        baseCommit: resolvedBase,
        appliedFiles: [],
        contentDigest: payload.contentDigest,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async cleanupLocalWorktree(cwd: string, worktreePath: string): Promise<void> {
    const repo = await this.inspectCheckout(cwd);
    const resolvedWorktree = this.directory(worktreePath);
    const base = path.basename(resolvedWorktree);
    const parentBase = path.basename(path.dirname(resolvedWorktree));
    if (parentBase !== '.multiharness-worktrees' || !base.startsWith('mh-patch-')) {
      throw new Error('只能清理补丁传输创建的专用工作区。');
    }
    const branch = await runGit(resolvedWorktree, ['symbolic-ref', '--short', '-q', 'HEAD'])
      .then(s => s.trim())
      .catch(() => '');
    await runGit(repo.top, [...repo.options, 'worktree', 'remove', '--force', '--', resolvedWorktree]);
    if (branch && branch.startsWith('mh/patch-')) {
      await runGit(repo.top, ['branch', '-D', branch]).catch(() => {});
    }
  }

  async cleanupTransfer(
    transferId: string,
    runRemoteCleanup: (targetHostId: string, targetCwd: string, worktreePath: string) => Promise<void>,
  ): Promise<PatchTransferRecord> {
    if (!this.store) throw new Error('PatchTransferManager 缺少持久化存储。');
    const record = this.store.getPatchTransfer(transferId);
    if (!record) throw new Error(`未找到补丁传输记录：${transferId}`);
    if (record.worktreePath) {
      await runRemoteCleanup(record.targetHostId, record.targetCwd, record.worktreePath);
    }
    const updated: PatchTransferRecord = {
      ...record,
      status: 'cleaned',
      worktreePath: undefined,
      updatedAt: nowIso(),
    };
    this.emit(updated);
    return updated;
  }
}
