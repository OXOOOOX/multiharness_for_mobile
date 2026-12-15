import { execFile } from 'node:child_process';
import { ProjectGit } from './projectGit.js';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  worktreePath: string;
  branchName: string;
}

export class WorktreeManager {
  constructor(
    dataDir: string,
    private readonly git = new ProjectGit(undefined, dataDir),
    private readonly hostId = 'local',
  ) {}

  async isGitRepo(cwd: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd,
        timeout: 4000,
        windowsHide: true,
      });
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  async createWorktree(cwd: string, sessionId: string): Promise<WorktreeInfo> {
    const branchName = 'mh/' + sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
    const result = await this.git.handle({ action: 'create', hostId: this.hostId, cwd, branch: branchName });
    return { worktreePath: result.cwd, branchName };
  }

  async isClean(cwd: string): Promise<boolean> {
    try {
      await execFileAsync('git', ['diff', '--quiet', '--'], { cwd, timeout: 4000, windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }

  async readDiff(targetDir: string): Promise<string | null> {
    const isRepo = await this.isGitRepo(targetDir);
    if (!isRepo) return null;
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--no-color'], {
        cwd: targetDir,
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async removeWorktree(repoCwd: string, worktreePath: string): Promise<void> {
    await this.git.handle({ action: 'remove', hostId: this.hostId, cwd: repoCwd, worktreePath });
  }
}
