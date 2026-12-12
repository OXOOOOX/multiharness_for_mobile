import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  worktreePath: string;
  branchName: string;
}

export class WorktreeManager {
  private readonly baseDir: string;

  constructor(dataDir: string) {
    this.baseDir = path.join(dataDir, 'worktrees');
  }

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

  async createWorktree(cwd: string, sessionId: string): Promise<WorktreeInfo | null> {
    const isRepo = await this.isGitRepo(cwd);
    if (!isRepo) return null;

    fs.mkdirSync(this.baseDir, { recursive: true });
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
    const branchName = `mh/${safeId}`;
    const worktreePath = path.join(this.baseDir, safeId);

    if (fs.existsSync(worktreePath)) {
      return { worktreePath, branchName };
    }

    try {
      await execFileAsync('git', ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'], {
        cwd,
        timeout: 15000,
        windowsHide: true,
      });
      return { worktreePath, branchName };
    } catch {
      return null;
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
    if (!fs.existsSync(worktreePath)) return;
    try {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreePath], {
        cwd: repoCwd,
        timeout: 10000,
        windowsHide: true,
      });
    } catch {
      // Best-effort cleanup
    }
  }
}
