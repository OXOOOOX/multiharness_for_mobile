import { execFile } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { HostInfo, JobDispatch, JobExecution, JobResult } from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';
import { isProjectPath, runReadOnlyAgent } from './assistant.js';

const exec = promisify(execFile);

export function detectFatalAgentOutputError(output: string): string | null {
  const trimmed = output.trim();
  if (!trimmed || trimmed.length > 1200) return null;
  const matched =
    /^codex can't reach\b/i.test(trimmed) ||
    /\bworkspace routing discovery timed out\b/i.test(trimmed) ||
    /^eligibility check failed:/i.test(trimmed) ||
    /\b(?:failed to reach|could not connect to|cannot reach)\s+(?:chatgpt\.com|api\.openai\.com|daily-cloudcode-pa\.googleapis\.com|googleapis\.com)\b/i.test(trimmed) ||
    /^(?:error|fatal):\s*(?:failed to connect|network error|econnrefused|etimedout|unexpected eof|401|403|unauthorized|authentication failed)/i.test(trimmed);
  if (!matched) return null;
  if (/reach|timed out|eof|connect|proxy|network/i.test(trimmed)) {
    return `执行端 Agent 网络连接失败（请检查目标设备的网络或 HTTP_PROXY/HTTPS_PROXY 配置）：${trimmed.slice(0, 400)}`;
  }
  return `执行端 Agent 失败：${trimmed.slice(0, 400)}`;
}

export async function localHardware(): Promise<HostInfo['hardware']> {
  const cpus = os.cpus();
  let gpus: string[] = [];
  try {
    const options = { timeout: 5000, windowsHide: true };
    if (process.platform === 'darwin') {
      const { stdout } = await exec('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], options);
      const info = JSON.parse(stdout);
      gpus = info.SPDisplaysDataType.map((gpu: { sppci_model: string }) => gpu.sppci_model).filter(Boolean);
    } else {
      const { stdout } = await exec('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], options);
      gpus = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    }
  } catch {
    // Optional hardware probe. CPU jobs also run on machines without GPU drivers.
  }
  return { cpu: cpus[0]?.model ?? os.arch(), cores: cpus.length, memoryBytes: os.totalmem(), gpus };
}

async function train(signal: AbortSignal): Promise<Pick<JobResult, 'epochs' | 'lossBefore' | 'lossAfter'>> {
  // Resolve the registered program on the executing host, independent of the Hub's cwd.
  const entry = new URL(import.meta.url.endsWith('.ts') ? './trainSmoke.ts' : './trainSmoke.js', import.meta.url);
  const { stdout } = await exec(process.execPath, [fileURLToPath(entry)], {
    signal, timeout: 30_000, windowsHide: true,
  });
  const { epochs, lossBefore, lossAfter } = JSON.parse(stdout);
  if (epochs !== 1 || !Number.isFinite(lossBefore) || !Number.isFinite(lossAfter)) {
    throw new Error('训练进程未返回有效指标。');
  }
  return { epochs, lossBefore, lossAfter };
}

export class JobRunner {
  private readonly active = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();

  constructor(
    private readonly host: HostInfo,
    private readonly store: SqliteStore,
    private readonly publish: (execution: JobExecution) => void,
    private readonly runNative?: (dispatch: JobDispatch, signal: AbortSignal) => Promise<{sessionId: string; output: string}>,
  ) {
    store.interruptExecutions();
  }

  start(dispatch: JobDispatch): JobExecution {
    const { id, plan } = dispatch;
    if (!/^job_[a-zA-Z0-9_-]{1,100}$/.test(id) || plan.hostId !== this.host.hostId) {
      throw new Error('执行请求与本机不匹配。');
    }
    if (plan.kind === 'agent') {
      const agent = this.host.harnesses.find(h => h.kind === plan.harness && h.available);
      if (!['codex', 'deepseek', 'gemini', 'antigravity'].includes(plan.harness) || typeof plan.prompt !== 'string' ||
          !plan.prompt.trim() || plan.prompt.length > 16_384 || !agent) {
        throw new Error('缺少可执行的 Agent 或任务内容。');
      }
      if (plan.mode === 'native') {
        if (!this.runNative || !agent.acp || !isProjectPath(plan.cwd, this.host.platform)) {
          throw new Error('执行机缺少原生会话能力或项目路径无效。');
        }
      } else if ((plan.mode !== undefined && plan.mode !== 'background') || plan.cwd !== undefined) {
        throw new Error('后台任务不可指定工作目录或其他执行模式。');
      }
    } else if (plan.kind !== 'train-smoke' || !this.host.jobs?.includes(plan.kind)) {
      throw new Error('任务入口未登记。');
    }

    if (this.shutdown.signal.aborted) {
      throw new Error('执行服务正在关闭。');
    }
    const execution: JobExecution = { id, plan, status: 'running' };
    const claimResult = this.store.withTransaction(() => {
      if (this.store.claimExecution(execution)) {
        return { claimed: true as const, execution };
      }
      const existing = this.store.getExecution(id);
      if (!existing) {
        throw new Error('无法读取已存在的任务执行记录。');
      }
      if (!isDeepStrictEqual(existing.plan, plan)) {
        throw new Error('任务 ID 已用于另一项操作。');
      }
      return { claimed: false as const, execution: existing };
    });
    if (!claimResult.claimed) {
      return claimResult.execution;
    }
    this.publish(execution);
    const worker = this.execute(execution).finally(() => this.active.delete(worker));
    this.active.add(worker);
    return execution;
  }

  private async execute(execution: JobExecution): Promise<void> {
    const started = performance.now();
    const { plan } = execution;
    const signal = this.shutdown.signal;
    try {
      const outcome = plan.kind === 'train-smoke'
        ? await train(signal)
        : plan.mode === 'native'
          ? await this.runNative!({ id: execution.id, plan }, signal)
          : { output: await runReadOnlyAgent({ goal: plan.prompt, assistant: plan.harness, signal }) };
      signal.throwIfAborted();
      if ('output' in outcome && typeof outcome.output === 'string') {
        const fatal = detectFatalAgentOutputError(outcome.output);
        if (fatal) throw new Error(fatal);
      }
      execution.result = {
        hostId: this.host.hostId,
        hostName: this.host.name,
        platform: process.platform,
        elapsedMs: Math.round(performance.now() - started),
        exitCode: 0,
        ...outcome,
      };
      execution.status = 'completed';
    } catch (error) {
      execution.status = signal.aborted ? 'interrupted' : 'failed';
      execution.error = signal.aborted ? '执行服务已停止。' : String(error).slice(0, 2000);
    }
    this.store.finishExecution(execution);
    this.publish(execution);
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled(this.active);
  }
}
