import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  OrcaAgentObservation,
  OrcaConnection,
  OrcaHostCandidate,
  OrcaProjectCandidate,
  OrcaWorktreeCandidate,
} from '@multiharness/protocol';
import { resolveExecutable } from '../../adapters/base.js';
import {
  ORCA_OUTPUT_MAX_BYTES,
  parseOrcaAgents,
  parseOrcaHosts,
  parseOrcaProjects,
  parseOrcaStatus,
  parseOrcaWorktrees,
  type OrcaStatusSummary,
} from './normalize.js';

const execFileAsync = promisify(execFile);

const TARGET_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const DEFAULT_TIMEOUT_MS = 5000;
const BACKOFF_MS = [15_000, 30_000, 60_000] as const;

export type OrcaSubcommand =
  | ['status', '--json']
  | ['host', 'list', '--json']
  | ['project', 'list', '--json']
  | ['repo', 'list', '--json']
  | ['worktree', 'list', '--json']
  | ['agent', 'list', '--json'];

export interface OrcaTargetFilter {
  hostId?: string;
  projectId?: string;
}

export type OrcaExecRunner = (
  bin: string,
  args: string[],
  opts: { timeoutMs: number; maxBytes: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr?: string; exitCode?: number }>;

export interface OrcaClientOptions {
  connectionId?: string;
  enabled?: boolean;
  orcaBin?: string;
  hostScope?: string;
  accountScope?: string;
  timeoutMs?: number;
  now?: () => number;
  resolveBin?: () => Promise<string | null>;
  execRunner?: OrcaExecRunner;
}

export type OrcaQueryResult<T> =
  | { ok: true; status: 'ready'; data: T; connection: OrcaConnection }
  | { ok: false; status: OrcaConnection['status']; error?: string; connection: OrcaConnection };

function sanitizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/(?:Bearer|Basic|Token)\s+\S+/gi, '[redacted]')
    .trim()
    .slice(0, 240);
}

function validateTargetFilter(filter?: OrcaTargetFilter): string[] {
  if (!filter) return [];
  const extra: string[] = [];
  if (filter.hostId !== undefined) {
    if (!TARGET_ID_RE.test(filter.hostId)) {
      throw new Error('Orca hostId 参数格式无效。');
    }
    extra.push('--host', filter.hostId);
  }
  if (filter.projectId !== undefined) {
    if (!TARGET_ID_RE.test(filter.projectId)) {
      throw new Error('Orca projectId 参数格式无效。');
    }
    extra.push('--project', filter.projectId);
  }
  return extra;
}

const ALLOWED_SUBCOMMANDS = new Set([
  'status --json',
  'host list --json',
  'project list --json',
  'repo list --json',
  'worktree list --json',
  'agent list --json',
]);

async function defaultExecRunner(
  bin: string,
  args: string[],
  opts: { timeoutMs: number; maxBytes: number; windowsHide: boolean },
): Promise<{ stdout: string; stderr?: string; exitCode?: number }> {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    timeout: opts.timeoutMs,
    maxBuffer: opts.maxBytes + 1,
    windowsHide: opts.windowsHide,
    encoding: 'utf8',
  });
  return { stdout, stderr, exitCode: 0 };
}

/**
 * Read-only Orca CLI client with strict subcommand allowlisting, single in-flight
 * locking per connection, output capping, backoff, and stale detection.
 */
export class OrcaClient {
  private enabled: boolean;
  private readonly connection: OrcaConnection;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly execRunner: OrcaExecRunner;
  private readonly customResolveBin?: () => Promise<string | null>;
  private readonly orcaBin?: string;
  private inFlight: Promise<void> = Promise.resolve();
  private nextRetryAt = 0;

  constructor(opts: OrcaClientOptions = {}) {
    this.enabled = Boolean(opts.enabled);
    this.orcaBin = opts.orcaBin;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = opts.now ?? (() => Date.now());
    this.execRunner = opts.execRunner ?? defaultExecRunner;
    this.customResolveBin = opts.resolveBin;
    this.connection = {
      connectionId: opts.connectionId ?? 'orca-local',
      hostScope: opts.hostScope ?? 'local',
      accountScope: opts.accountScope ?? 'default',
      status: this.enabled ? 'ready' : 'disabled',
      generation: 0,
      consecutiveFailures: 0,
    };
  }

  getConnection(): OrcaConnection {
    return { ...this.connection };
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.connection.status = 'disabled';
      this.connection.lastError = undefined;
    } else if (this.connection.status === 'disabled') {
      this.connection.status = 'ready';
      this.nextRetryAt = 0;
    }
  }

  isInBackoff(): boolean {
    return this.now() < this.nextRetryAt;
  }

  private async resolveBinary(): Promise<string | null> {
    if (this.customResolveBin) {
      const resolved = await this.customResolveBin();
      if (!resolved || /\.ps1$/i.test(resolved)) return null;
      return resolved;
    }
    if (this.orcaBin) {
      if (/\.ps1$/i.test(this.orcaBin)) return null;
      if (this.execRunner !== defaultExecRunner) return this.orcaBin;
      return resolveExecutable([this.orcaBin]);
    }
    if (this.execRunner !== defaultExecRunner) {
      return 'orca';
    }
    const candidates = ['orca', 'orca.exe'];
    if (process.platform === 'darwin') {
      candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca');
    }
    return resolveExecutable(candidates, 'ORCA_BIN');
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.inFlight.then(fn, fn);
    this.inFlight = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private recordFailure(status: OrcaConnection['status'], message: string): void {
    this.connection.consecutiveFailures += 1;
    this.connection.lastError = sanitizeError(message);
    if (status === 'not_installed') {
      this.connection.status = 'not_installed';
    } else {
      this.connection.status = this.connection.consecutiveFailures >= 2 ? 'stale' : 'error';
    }
    const backoffIndex = Math.min(this.connection.consecutiveFailures - 1, BACKOFF_MS.length - 1);
    this.nextRetryAt = this.now() + BACKOFF_MS[backoffIndex];
  }

  private recordSuccess(): void {
    this.connection.consecutiveFailures = 0;
    this.connection.lastError = undefined;
    this.connection.status = 'ready';
    this.connection.generation += 1;
    this.connection.lastSuccessAt = new Date(this.now()).toISOString();
    this.nextRetryAt = 0;
  }

  private async runAllowlisted<T>(
    baseCmd: OrcaSubcommand,
    parser: (stdout: string, generation: number) => T,
    filter?: OrcaTargetFilter,
    opts?: { force?: boolean },
  ): Promise<OrcaQueryResult<T>> {
    if (!this.enabled) {
      this.connection.status = 'disabled';
      return { ok: false, status: 'disabled', connection: this.getConnection() };
    }

    const cmdKey = baseCmd.join(' ');
    if (!ALLOWED_SUBCOMMANDS.has(cmdKey)) {
      this.recordFailure('error', '不允许执行的 Orca 子命令。');
      return {
        ok: false,
        status: this.connection.status,
        error: this.connection.lastError,
        connection: this.getConnection(),
      };
    }

    return this.enqueue(async () => {
      if (!this.enabled) {
        this.connection.status = 'disabled';
        return { ok: false, status: 'disabled', connection: this.getConnection() };
      }

      if (!opts?.force && this.isInBackoff()) {
        return {
          ok: false,
          status: this.connection.status,
          error: this.connection.lastError ?? 'Orca 处于失败退避期。',
          connection: this.getConnection(),
        };
      }

      let args: string[];
      try {
        args = [...baseCmd, ...validateTargetFilter(filter)];
      } catch (err) {
        this.recordFailure('error', sanitizeError(err));
        return {
          ok: false,
          status: this.connection.status,
          error: this.connection.lastError,
          connection: this.getConnection(),
        };
      }

      let bin: string | null = null;
      try {
        bin = await this.resolveBinary();
      } catch {
        bin = null;
      }

      if (!bin) {
        this.recordFailure('not_installed', '未检测到 Orca CLI 可执行文件。');
        return {
          ok: false,
          status: this.connection.status,
          error: this.connection.lastError,
          connection: this.getConnection(),
        };
      }

      try {
        const res = await this.execRunner(bin, args, {
          timeoutMs: this.timeoutMs,
          maxBytes: ORCA_OUTPUT_MAX_BYTES,
          windowsHide: true,
        });
        if (typeof res.exitCode === 'number' && res.exitCode !== 0) {
          throw new Error(`Orca CLI 退出码 ${res.exitCode}`);
        }
        if (Buffer.byteLength(res.stdout ?? '', 'utf8') > ORCA_OUTPUT_MAX_BYTES) {
          throw new Error('Orca CLI 输出超过 2 MiB 上限。');
        }
        const nextGeneration = this.connection.generation + 1;
        const data = parser(res.stdout, nextGeneration);
        this.recordSuccess();
        return { ok: true, status: 'ready', data, connection: this.getConnection() };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          this.recordFailure('not_installed', '未检测到 Orca CLI 可执行文件。');
        } else {
          this.recordFailure('error', sanitizeError(err));
        }
        return {
          ok: false,
          status: this.connection.status,
          error: this.connection.lastError,
          connection: this.getConnection(),
        };
      }
    });
  }

  async status(opts?: { force?: boolean }): Promise<OrcaQueryResult<OrcaStatusSummary>> {
    const res = await this.runAllowlisted(['status', '--json'], (stdout) => parseOrcaStatus(stdout), undefined, opts);
    if (res.ok) {
      if (res.data.runtimeId) this.connection.runtimeId = res.data.runtimeId;
      if (res.data.version) this.connection.version = res.data.version;
      if (res.data.hostScope) this.connection.hostScope = res.data.hostScope;
      if (res.data.accountScope) this.connection.accountScope = res.data.accountScope;
      if (!res.data.ok) {
        this.recordFailure('error', 'Orca 运行时未启动或不可达。');
        return {
          ok: false,
          status: this.connection.status,
          error: this.connection.lastError,
          connection: this.getConnection(),
        };
      }
      return { ...res, connection: this.getConnection() };
    }
    return res;
  }

  listHosts(opts?: { force?: boolean }): Promise<OrcaQueryResult<OrcaHostCandidate[]>> {
    return this.runAllowlisted(['host', 'list', '--json'], (stdout) => parseOrcaHosts(stdout), undefined, opts);
  }

  listProjects(opts?: { force?: boolean }): Promise<OrcaQueryResult<OrcaProjectCandidate[]>> {
    return this.runAllowlisted(['project', 'list', '--json'], (stdout) => parseOrcaProjects(stdout), undefined, opts);
  }

  listRepos(opts?: { force?: boolean }): Promise<OrcaQueryResult<unknown>> {
    return this.runAllowlisted(['repo', 'list', '--json'], (stdout) => parseOrcaProjects(stdout), undefined, opts);
  }

  listWorktrees(
    filter?: OrcaTargetFilter,
    opts?: { force?: boolean },
  ): Promise<OrcaQueryResult<OrcaWorktreeCandidate[]>> {
    return this.runAllowlisted(
      ['worktree', 'list', '--json'],
      (stdout) => parseOrcaWorktrees(stdout),
      filter,
      opts,
    );
  }

  listAgents(
    filter?: OrcaTargetFilter,
    opts?: { force?: boolean },
  ): Promise<OrcaQueryResult<OrcaAgentObservation[]>> {
    return this.runAllowlisted(
      ['agent', 'list', '--json'],
      (stdout, generation) =>
        parseOrcaAgents(stdout, {
          connectionId: this.connection.connectionId,
          generation,
          observedAt: new Date(this.now()).toISOString(),
          orcaHostId: filter?.hostId,
        }),
      filter,
      opts,
    );
  }
}
