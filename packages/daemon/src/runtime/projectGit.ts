import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectBranch, ProjectRequest, ProjectResponse, ProjectWorktree } from '@multiharness/protocol';
import { resolveExecutable } from '../adapters/base.js';

const exec = promisify(execFile);
const DIFF_LIMIT = 192 * 1024;
let gitPath: Promise<string | null> | undefined;

function within(root: string, target: string) {
  if (process.platform === 'win32') {
    if (path.win32.parse(root).root.toLowerCase() !== path.win32.parse(target).root.toLowerCase()) {
      return false;
    }
  }
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// Keep repository hooks, external diff drivers, the filesystem monitor and
// automatic network fetches out of interactive project operations.
async function git(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024) {
  // Resolve in the daemon environment, never by searching an arbitrary checkout for git.exe.
  const binary = await (gitPath ??= resolveExecutable([process.platform === 'win32' ? 'git.exe' : 'git']));
  if (!binary) throw Object.assign(new Error('未安装 Git。'), { code: 'ENOENT' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return (await exec(binary, [
    '--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', ...args,
  ], {
    cwd, windowsHide: true, timeout: 15_000, maxBuffer, encoding: 'utf8',
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  })).stdout;
}

interface Checkout {
  cwd: string;
  common: string;
  gitDir: string;
  options: string[];
}

function baseCommit(project: ProjectResponse, base?: string) {
  if (!base || base === 'HEAD') {
    const commit = project.worktrees.find(tree => tree.path === project.cwd)?.commit;
    if (!commit || /^0+$/.test(commit)) throw new Error('请先在仓库创建初始提交。');
    return commit;
  }
  const matches = project.branches.filter(branch => branch.name === base);
  if (matches.length !== 1) throw new Error('请选择唯一、已存在的基准分支。');
  return matches[0].commit;
}

function localBranch(project: ProjectResponse, name: string) {
  const branch = project.branches.find(branch => !branch.remote && branch.name === name);
  if (!branch) throw new Error('请选择已有的本地分支。');
  if (branch.worktreePath) throw new Error('该分支已在工作区打开，请直接选择对应的工作区。');
}

async function dirty(repo: Checkout, operation?: 'switch' | 'remove') {
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START']
    .some(name => fs.existsSync(path.join(repo.gitDir, name)))) return true;
  try {
    // status deliberately hides skip-worktree and assume-unchanged entries.
    // A clean working tree for display alone is insufficient for mutations.
    if (operation && /(?:^|\0)[a-zS] /.test(await git(repo.cwd, ['ls-files', '-v', '-z']))) return true;
    const result = await git(repo.cwd, [
      ...repo.options, 'status', '--porcelain=v1', '-z', '--untracked-files=normal',
      '--ignore-submodules=none', ...(operation === 'remove' ? ['--ignored'] : []),
    ]);
    return result.length > 0;
  } catch {
    // A timeout, failed clean filter or huge status must never enable removal.
    return true;
  }
}

async function diff(repo: Checkout, project: ProjectResponse, base?: string) {
  const start = base && base !== 'HEAD'
    ? (await git(repo.cwd, ['merge-base', baseCommit(project, base), baseCommit(project)])).trim()
    : baseCommit(project);
  try {
    const text = await git(repo.cwd, [
      ...repo.options, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=dirty', start, '--',
    ], DIFF_LIMIT);
    return { diff: text, truncated: false };
  } catch (error) {
    const failure = error as { code?: string; stdout?: string };
    if (failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || !failure.stdout) throw error;
    const bytes = Buffer.from(failure.stdout);
    return { diff: new TextDecoder().decode(bytes.subarray(0, DIFF_LIMIT), { stream: true }), truncated: true };
  }
}

export type ExternalOwnershipInfo = {
  manager: 'hub' | 'orca' | 'external' | 'unknown';
  busy?: boolean;
  reason?: string;
};

export class ProjectGit {
  private readonly busy = new Set<string>();
  private readonly owned = new Set<string>();
  private readonly root?: string;

  constructor(
    root?: string,
    private readonly dataDir?: string,
    private readonly assertIdle?: (checkout: string) => void,
    private readonly externalOwnershipCheck?: (checkout: string) => ExternalOwnershipInfo | undefined,
  ) {
    if (root) this.root = fs.realpathSync.native(path.normalize(root));
  }

  private directory(raw?: string) {
    if (!raw || typeof raw !== 'string' || /[\0\r\n]/.test(raw) || !path.isAbsolute(raw)) {
      throw new Error('请选择目标设备上现有的绝对目录。');
    }
    if (process.platform === 'win32' && !/^[a-z]:[\\/]|^\\\\/i.test(raw)) {
      throw new Error('请选择目标设备上现有的绝对目录。');
    }
    const normalized = path.normalize(raw);
    if (!fs.statSync(normalized, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('请选择目标设备上现有的绝对目录。');
    }
    const resolved = fs.realpathSync.native(normalized);
    if (this.root && !within(this.root, resolved)) throw new Error('项目或 Git 目录超出设备允许的根目录。');
    return resolved;
  }

  private async checkout(cwd: string): Promise<Checkout | undefined> {
    const info = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'])
      .catch((error: NodeJS.ErrnoException) => {
        if (Number(error.code) === 128 || error.code === 'ENOENT') return undefined;
        throw error;
      });
    if (!info) return;
    const lines = info.split(/\r?\n/);
    if (lines.length !== 4) throw new Error('Git 目录格式无效。');
    const [top, common, gitDir] = lines.slice(0, 3).map(dir => this.directory(dir));
    if (fs.lstatSync(path.join(common, 'worktrees'), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Git 工作区管理目录不能是符号链接。');
    }

    // .gitattributes can invoke configured clean/smudge commands even on status.
    const keys = await git(top, ['config', '--null', '--list', '--name-only', '--includes']);
    const options = keys.split('\0').filter(key => /^filter\..+\.(clean|smudge|process)$/i.test(key))
      .flatMap(key => ['-c', key + '=']);
    return { cwd: top, common, gitDir, options };
  }

  // A same-named directory recreated outside the service must not inherit
  // permission to remove the previous worktree. Bind to its .git file identity.
  private identity(common: string, cwd: string) {
    const pointer = fs.lstatSync(path.join(cwd, '.git'), { bigint: true });
    if (!pointer.isFile()) return;
    return createHash('sha256').update(JSON.stringify([common, cwd, String(pointer.dev),
      String(pointer.ino), String(pointer.birthtimeNs)])).digest('hex');
  }

  private instanceIdentity(common: string, cwd: string): string | undefined {
    const linked = this.identity(common, cwd);
    if (linked) return linked;
    const target = fs.lstatSync(path.join(cwd, '.git'), { bigint: true, throwIfNoEntry: false })
      ?? fs.lstatSync(cwd, { bigint: true, throwIfNoEntry: false });
    if (!target) return undefined;
    return createHash('sha256').update(JSON.stringify([common, cwd, String(target.dev),
      String(target.ino), String(target.birthtimeNs)])).digest('hex');
  }

  private assertExternalIdle(checkout: string, managed: boolean): void {
    const check = this.externalOwnershipCheck?.(checkout);
    if (!check) return;
    if (check.manager === 'orca') {
      throw new Error(check.reason || '该工作区由 Orca 管理，已阻止冲突的 Git 写入操作。');
    }
    if (check.busy) {
      throw new Error(check.reason || '该工作区正被外部任务占用，请稍后再试。');
    }
    if (managed && check.manager === 'unknown') {
      throw new Error(check.reason || '受管工作区的外部归属状态未知，已阻止写入操作。');
    }
  }

  private isManaged(common: string, cwd: string) {
    const id = this.identity(common, cwd);
    if (!id) return false;
    return this.dataDir ? fs.existsSync(path.join(this.dataDir, 'project-owners', id)) : this.owned.has(id);
  }

  private mark(id: string, owned: boolean) {
    if (!this.dataDir) {
      if (owned) this.owned.add(id);
      else this.owned.delete(id);
      return;
    }
    const dir = path.join(this.dataDir, 'project-owners');
    if (owned) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, id), '', { flag: 'wx', mode: 0o600 });
    } else {
      fs.unlinkSync(path.join(dir, id));
    }
  }

  private async inspect(repo: Checkout): Promise<ProjectResponse> {
    const [listed, refs] = await Promise.all([
      git(repo.cwd, ['worktree', 'list', '--porcelain', '-z']),
      git(repo.cwd, ['for-each-ref', '--sort=-committerdate',
        '--format=%(refname)%00%(objectname)%00%(committerdate:iso8601-strict)%00%(symref)', 'refs/heads', 'refs/remotes']),
    ]);
    const records = listed.split('\0\0').filter(Boolean).map(record => record.split('\0'));
    if (!records[0]?.[0].startsWith('worktree ') || records[0].includes('bare')) {
      throw new Error('请选择包含主工作区的仓库。');
    }
    const root = this.directory(records[0][0].slice('worktree '.length));
    const worktrees: ProjectWorktree[] = [];
    for (const fields of records) {
      // A stale registration or an out-of-scope checkout may belong to a
      // different user. Do not reveal its path or inspect its files.
      if (fields.some(line => line.startsWith('prunable'))) continue;
      const field = (prefix: string) => fields.find(line => line.startsWith(prefix))?.slice(prefix.length);
      let checkout: Checkout | undefined;
      try {
        const cwd = this.directory(field('worktree '));
        checkout = cwd === repo.cwd ? repo : await this.checkout(cwd);
        if (checkout?.common !== repo.common || checkout.cwd !== cwd) continue;
      } catch {
        continue;
      }
      const managed = checkout.cwd !== root && this.isManaged(repo.common, checkout.cwd);
      const ext = this.externalOwnershipCheck?.(checkout.cwd);
      worktrees.push({
        path: checkout.cwd, branch: field('branch refs/heads/'), commit: field('HEAD ') || '',
        dirty: await dirty(checkout), locked: fields.some(line => line.startsWith('locked')),
        managed,
        instanceId: this.instanceIdentity(repo.common, checkout.cwd),
        manager: ext?.manager ?? (managed ? 'hub' : 'external'),
        externalBusy: ext?.busy,
        busyReason: ext?.reason,
      });
    }
    const active = worktrees.find(tree => tree.path === repo.cwd);
    if (!active || !worktrees.some(tree => tree.path === root)) throw new Error('未找到匹配的 Git 工作区。');
    const branches: ProjectBranch[] = [];
    for (const line of refs.split(/\r?\n/)) {
      const [ref, commit, updatedAt, symbolic] = line.split('\0');
      if (!ref || symbolic) continue;
      const remote = ref.startsWith('refs/remotes/');
      const name = ref.slice(remote ? 'refs/remotes/'.length : 'refs/heads/'.length);
      const worktreePath = remote ? undefined : worktrees.find(tree => tree.branch === name)?.path;
      branches.push({ name, remote, commit, updatedAt, worktreePath });
    }
    return { git: true, root, cwd: repo.cwd, branch: active.branch, branches, worktrees };
  }

  private async create(repo: Checkout, project: ProjectResponse, input: ProjectRequest, branch: string) {
    const args = ['worktree', 'add', '--no-guess-remote'];
    let start: string;
    if (input.existing) {
      localBranch(project, branch);
      start = branch;
    } else {
      if (project.branches.some(ref => !ref.remote && ref.name === branch)) throw new Error('该本地分支已存在。');
      let refPath = repo.common;
      for (const segment of ['refs', 'heads', ...branch.split('/')]) {
        refPath = path.join(refPath, segment);
        if (fs.lstatSync(refPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error('Git 分支路径包含符号链接。');
        }
      }
      start = baseCommit(project, input.base);
      args.push('--no-track', '-b', branch);
    }
    // Keep generated checkouts outside the primary working files even when
    // --root is the repository itself. Never accept the destination from RPC.
    const parent = path.dirname(project.root);
    const dir = path.join(this.root && !within(this.root, parent) ? repo.common : parent, '.multiharness-worktrees');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    if (fs.lstatSync(dir).isSymbolicLink() || this.directory(dir) !== dir) throw new Error('工作区存放目录无效。');
    const target = fs.mkdtempSync(path.join(dir, 'mh-'));
    try {
      await git(repo.cwd, [...repo.options, ...args, '--', target, start]);
    } catch (error) {
      // Only discard the empty reservation. Never delete checked-out files or a branch on failure.
      try { fs.rmdirSync(target); } catch { /* Git may have cleaned up already. */ }
      throw error;
    }
    const created = await this.checkout(this.directory(target));
    if (created?.common !== repo.common || created.cwd !== target) throw new Error('新工作区与请求的仓库不匹配。');
    const id = this.identity(repo.common, target);
    if (!id) throw new Error('无法记录新工作区的身份。');
    this.mark(id, true);
    return this.inspect(created);
  }

  private async update(repo: Checkout, project: ProjectResponse, input: ProjectRequest) {
    if (input.action === 'remove') {
      const target = this.directory(input.worktreePath);
      const tree = project.worktrees.find(item => item.path === target);
      const resolvedInput = path.resolve(input.worktreePath!);
      const targetMatches = process.platform === 'win32'
        ? target.toLowerCase() === resolvedInput.toLowerCase()
        : target === resolvedInput;
      if (!targetMatches || target === project.root || !tree?.managed || tree.locked || !tree.branch) {
        throw new Error('只能移除由本服务创建、已关联分支且未锁定的工作区。');
      }
      const current = await this.checkout(target);
      const primary = await this.checkout(project.root);
      if (current?.common !== repo.common || primary?.common !== repo.common || current.cwd !== target ||
          !this.isManaged(repo.common, target)) throw new Error('工作区与仓库身份不匹配。');
      if (await dirty(current, 'remove')) throw new Error('工作区包含改动、未跟踪或被忽略的文件，无法移除。');
      const id = this.identity(repo.common, target)!;
      this.assertExternalIdle(target, true);
      this.assertIdle?.(target);
      await git(primary.cwd, [...current.options, 'worktree', 'remove', '--', target]);
      this.mark(id, false);
      return this.inspect(primary);
    }

    const branch = input.branch;
    if (!branch || typeof branch !== 'string' || branch.length > 240 || branch.startsWith('-') ||
        branch.startsWith('refs/') || branch === 'HEAD' || branch.includes('\0')) throw new Error('分支名无效。');
    await git(repo.cwd, ['check-ref-format', 'refs/heads/' + branch]).catch(() => { throw new Error('分支名无效。'); });
    const repoManaged = repo.cwd !== project.root && this.isManaged(repo.common, repo.cwd);
    if (input.action === 'create') {
      this.assertExternalIdle(repo.cwd, repoManaged);
      return this.create(repo, project, input, branch);
    }
    localBranch(project, branch);
    if (await dirty(repo, 'switch')) throw new Error('当前工作区存在未提交的改动或无法确认状态，请先检查再切换分支。');
    this.assertExternalIdle(repo.cwd, repoManaged);
    this.assertIdle?.(repo.cwd);
    await git(repo.cwd, [...repo.options, 'switch', '--no-guess', '--no-overwrite-ignore', '--', branch]);
    return this.inspect(repo);
  }

  async handle(input: ProjectRequest): Promise<ProjectResponse> {
    if (!input || !['inspect', 'diff', 'create', 'switch', 'remove'].includes(input.action) ||
        typeof input.hostId !== 'string' || !input.hostId ||
        (input.base !== undefined && typeof input.base !== 'string') ||
        (input.existing !== undefined && typeof input.existing !== 'boolean')) throw new Error('项目请求无效。');
    try {
      const cwd = this.directory(input.cwd);
      const repo = await this.checkout(cwd);
      if (!repo) {
        if (input.action !== 'inspect') throw new Error('此目录不是 Git 工作区。');
        return { git: false, root: cwd, cwd, branches: [], worktrees: [] };
      }
      if (this.busy.has(repo.common)) throw new Error('正在更新该仓库，请稍后重试。');
      if (input.action === 'inspect') return await this.inspect(repo);
      if (input.action === 'diff') {
        const project = await this.inspect(repo);
        return { ...project, ...await diff(repo, project, input.base) };
      }
      this.busy.add(repo.common);
      try {
        return await this.update(repo, await this.inspect(repo), input);
      } finally {
        this.busy.delete(repo.common);
      }
    } catch (error) {
      // Child process exceptions include command lines, absolute paths and raw Git stderr.
      if (error instanceof Error && 'code' in error) throw new Error('Git 操作失败，请检查仓库权限、分支和工作区状态。');
      throw error;
    }
  }
}
