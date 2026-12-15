import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MAX_ARTIFACT_BYTES,
  type ExperimentComparison,
  type ExperimentRunSpec,
  type GpuProbeStatus,
  type LrTrialMetrics,
  type ProjectResponse,
  type SubmitExperimentInput,
} from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';
import type { ApprovalGate } from './approvalGate.js';
import type { DualLrDatasetId, DualLrTrainResult } from './dualLrTrain.js';

const exec = promisify(execFile);

const VALID_GPU_STATUSES = new Set<GpuProbeStatus>(['cpu_only', 'gpu_ready', 'gpu_busy', 'gpu_offline']);
const VALID_DATASETS = new Set<DualLrDatasetId>(['synth-xor-v1', 'synth-quad-v1']);
const TERMINAL_EXPERIMENT_STATUSES = new Set<ExperimentComparison['status']>(['completed', 'failed', 'cancelled', 'denied']);

export interface ValidatedExperimentParams {
  requestId: string;
  hostId: string;
  cwd: string;
  datasetId: DualLrDatasetId;
  seed: number;
  epochs: number;
  learningRates: [number, number];
  maxDurationMs: number;
  preferDevice: 'cpu' | 'gpu';
}

export interface RepoInspectSnapshot {
  commit: string;
  dirty: boolean;
}

export interface StartExperimentPayload {
  experimentId: string;
  input: SubmitExperimentInput;
  commit: string;
  dirty: boolean;
  inputDigest: string;
  gpuProbeOverride?: GpuProbeStatus;
}

export interface ExperimentCoordinatorDeps {
  hubHostId: string;
  store: SqliteStore;
  publish?: (exp: ExperimentComparison) => void;
  probeGpu?: (hostId: string, modeOverride?: GpuProbeStatus) => Promise<GpuProbeStatus>;
  dispatchStart?: (hostId: string, payload: StartExperimentPayload) => Promise<ExperimentComparison>;
  cancelRemote?: (hostId: string, experimentId: string) => Promise<ExperimentComparison | void>;
}

export interface ExperimentRunnerOptions {
  logDir?: string;
  probeGpu?: (modeOverride?: GpuProbeStatus) => Promise<GpuProbeStatus>;
}

function nowIso(): string {
  return new Date().toISOString();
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

export function computeExperimentDigest(spec: Omit<ExperimentRunSpec, 'inputDigest'>): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalValue(spec))).digest('hex');
}

export function validateExperimentInput(req: SubmitExperimentInput): ValidatedExperimentParams {
  if (!req || typeof req.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(req.requestId)) {
    throw new Error('请提供有效的实验请求 ID（requestId）。');
  }
  if (typeof req.hostId !== 'string' || !req.hostId.trim()) {
    throw new Error('请指定实验执行主机（hostId）。');
  }
  if (typeof req.cwd !== 'string' || !req.cwd.trim() || req.cwd.length > 4096 || /[\0\r\n]/.test(req.cwd)) {
    throw new Error('请提供有效的项目工作目录（cwd）。');
  }
  const trimmedCwd = req.cwd.trim();
  if (!path.posix.isAbsolute(trimmedCwd) && !/^[a-z]:[\\/]|^\\\\/i.test(trimmedCwd)) {
    throw new Error('实验项目目录必须为绝对路径。');
  }

  const datasetId = (req.datasetId ?? 'synth-xor-v1') as DualLrDatasetId;
  if (!VALID_DATASETS.has(datasetId)) {
    throw new Error('不支持的数据集，仅支持 synth-xor-v1 或 synth-quad-v1。');
  }

  const seed = req.seed ?? 42;
  if (!Number.isInteger(seed)) {
    throw new Error('随机种子 seed 必须为整数。');
  }

  const epochs = req.epochs ?? 40;
  if (!Number.isInteger(epochs) || epochs < 1 || epochs > 500) {
    throw new Error('训练轮次 epochs 必须为 1 到 500 之间的整数。');
  }

  if (!Array.isArray(req.learningRates) || req.learningRates.length !== 2) {
    throw new Error('请提供两组正数且互不相同的学习率（learningRates）。');
  }
  const [lr0, lr1] = req.learningRates;
  if (!Number.isFinite(lr0) || !Number.isFinite(lr1) || lr0 <= 0 || lr1 <= 0 || lr0 > 10 || lr1 > 10 || lr0 === lr1) {
    throw new Error('两组学习率必须为有限正数（<= 10）且互不相同。');
  }

  const maxDurationMs = req.maxDurationMs ?? 30_000;
  if (!Number.isInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 120_000) {
    throw new Error('单次试验超时时间 maxDurationMs 必须为 1000 到 120000 毫秒之间的整数。');
  }

  const preferDevice = req.preferDevice ?? 'cpu';
  if (preferDevice !== 'cpu' && preferDevice !== 'gpu') {
    throw new Error('计算设备 preferDevice 仅支持 cpu 或 gpu。');
  }

  return {
    requestId: req.requestId,
    hostId: req.hostId.trim(),
    cwd: trimmedCwd,
    datasetId,
    seed,
    epochs,
    learningRates: [lr0, lr1],
    maxDurationMs,
    preferDevice,
  };
}

export async function probeGpu(modeOverride?: GpuProbeStatus): Promise<GpuProbeStatus> {
  if (modeOverride !== undefined) {
    if (!VALID_GPU_STATUSES.has(modeOverride)) {
      throw new Error(`无效的 GPU 探测状态：${String(modeOverride)}`);
    }
    return modeOverride;
  }
  const envOverride = process.env.MULTIHARNESS_GPU_PROBE?.trim() as GpuProbeStatus | undefined;
  if (envOverride && VALID_GPU_STATUSES.has(envOverride)) {
    return envOverride;
  }
  try {
    const { stdout } = await exec('nvidia-smi', [
      '--query-gpu=utilization.gpu,memory.used,memory.total',
      '--format=csv,noheader,nounits',
    ], { timeout: 3000, windowsHide: true });
    const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return 'cpu_only';
    const [utilStr] = lines[0].split(',').map(s => Number(s.trim()));
    if (Number.isFinite(utilStr) && utilStr >= 90) return 'gpu_busy';
    return 'gpu_ready';
  } catch {
    return 'cpu_only';
  }
}

function assertGpuUsable(preferDevice: 'cpu' | 'gpu', status: GpuProbeStatus): void {
  if (preferDevice !== 'gpu') return;
  if (status === 'gpu_ready') return;
  if (status === 'gpu_busy') {
    throw new Error('目标设备 GPU 当前正忙（gpu_busy），已暂停实验，禁止静默降级或伪造 GPU 运行。');
  }
  if (status === 'gpu_offline') {
    throw new Error('目标设备 GPU 当前离线（gpu_offline），无法执行 GPU 实验。');
  }
  throw new Error('目标设备仅支持 CPU（cpu_only），已拒绝以 GPU 模式运行。');
}

function extractRepoSnapshot(raw: RepoInspectSnapshot | ProjectResponse): RepoInspectSnapshot {
  if ('worktrees' in raw) {
    if (!raw.git) {
      throw new Error('目标目录不是 Git 仓库，无法绑定代码提交基线。');
    }
    const active = raw.worktrees.find(w => w.path === raw.cwd) ?? raw.worktrees[0];
    if (!active?.commit || /^0+$/.test(active.commit)) {
      throw new Error('目标 Git 仓库尚无初始提交，无法提交实验。');
    }
    return { commit: active.commit, dirty: Boolean(active.dirty) };
  }
  if (!raw || typeof raw.commit !== 'string' || !raw.commit.trim() || /^0+$/.test(raw.commit.trim())) {
    throw new Error('无法获取目标仓库的有效代码提交哈希。');
  }
  return { commit: raw.commit.trim(), dirty: Boolean(raw.dirty) };
}

function createInitialTrials(learningRates: [number, number], epochs: number): [LrTrialMetrics, LrTrialMetrics] {
  return [
    {
      trialIndex: 0,
      learningRate: learningRates[0],
      status: 'pending',
      epochsRequested: epochs,
      epochsCompleted: 0,
      lossCurve: [],
      elapsedMs: 0,
    },
    {
      trialIndex: 1,
      learningRate: learningRates[1],
      status: 'pending',
      epochsRequested: epochs,
      epochsCompleted: 0,
      lossCurve: [],
      elapsedMs: 0,
    },
  ];
}

export function evaluateComparability(exp: ExperimentComparison): ExperimentComparison {
  const [t0, t1] = exp.trials;
  const spec = exp.spec;

  if (!spec.codeCommit || !spec.datasetId || !Number.isInteger(spec.seed) || !Number.isInteger(spec.epochs)) {
    return {
      ...exp,
      comparable: false,
      winnerLr: undefined,
      incomparableReason: '实验规格缺少完整的代码提交、数据集、种子或轮次信息。',
    };
  }
  if (spec.learningRates[0] === spec.learningRates[1]) {
    return {
      ...exp,
      comparable: false,
      winnerLr: undefined,
      incomparableReason: '两组试验学习率相同，无法进行对比。',
    };
  }
  if (exp.status === 'cancelled' || exp.status === 'denied' || exp.status === 'needs_reconcile') {
    return {
      ...exp,
      comparable: false,
      winnerLr: undefined,
      incomparableReason: exp.incomparableReason || `实验状态为 ${exp.status}，结果不可比较。`,
    };
  }
  if (t0.status !== 'completed' || t1.status !== 'completed') {
    return {
      ...exp,
      comparable: false,
      winnerLr: undefined,
      incomparableReason: `仅当两组试验均完整完成才可比较（当前状态：lr0=${t0.status}, lr1=${t1.status}）。`,
    };
  }
  if (
    t0.epochsRequested !== spec.epochs ||
    t1.epochsRequested !== spec.epochs ||
    t0.epochsCompleted !== spec.epochs ||
    t1.epochsCompleted !== spec.epochs
  ) {
    return {
      ...exp,
      comparable: false,
      winnerLr: undefined,
      incomparableReason: '两组试验实际完成的训练轮次不一致，结果不可比较。',
    };
  }
  if (t0.error || t1.error || !Number.isFinite(t0.finalLoss) || !Number.isFinite(t1.finalLoss)) {
    return {
      ...exp,
      comparable: false,
      winnerLr: undefined,
      incomparableReason: '试验包含错误或缺少有效的最终损失值，结果不可比较。',
    };
  }

  const winnerLr = t0.finalLoss! <= t1.finalLoss! ? t0.learningRate : t1.learningRate;
  return {
    ...exp,
    comparable: true,
    winnerLr,
    incomparableReason: undefined,
  };
}

function buildCompactSummary(exp: ExperimentComparison): string {
  const [t0, t1] = exp.trials;
  if (exp.comparable && exp.winnerLr !== undefined) {
    return `双学习率实验已完成（commit ${exp.spec.codeCommit.slice(0, 8)}，${exp.spec.datasetId}，${exp.spec.epochs} epochs）：` +
      `lr=${t0.learningRate} finalLoss=${t0.finalLoss} (acc=${t0.accuracy}); ` +
      `lr=${t1.learningRate} finalLoss=${t1.finalLoss} (acc=${t1.accuracy})。优胜学习率：${exp.winnerLr}。`;
  }
  return `实验未达到可比完成条件（${exp.incomparableReason ?? exp.status}）。`;
}

export class ExperimentCoordinator {
  constructor(private readonly deps: ExperimentCoordinatorDeps) {}

  async submit(
    req: SubmitExperimentInput,
    repoInspect: (hostId: string, cwd: string) => Promise<RepoInspectSnapshot | ProjectResponse>,
    approvalGate: ApprovalGate,
    options?: { gpuProbeOverride?: GpuProbeStatus; expiresAt?: string },
  ): Promise<ExperimentComparison> {
    const valid = validateExperimentInput(req);
    if (options?.expiresAt !== undefined && !Number.isFinite(Date.parse(options.expiresAt))) {
      throw new Error('无效的实验审批过期时间。');
    }

    const gpuStatus = options?.gpuProbeOverride !== undefined
      ? await probeGpu(options.gpuProbeOverride)
      : this.deps.probeGpu
        ? await this.deps.probeGpu(valid.hostId)
        : await probeGpu();
    assertGpuUsable(valid.preferDevice, gpuStatus);

    const inspected = extractRepoSnapshot(await repoInspect(valid.hostId, valid.cwd));
    const specWithoutDigest: Omit<ExperimentRunSpec, 'inputDigest'> = {
      templateId: 'dual-lr-mlp',
      hostId: valid.hostId,
      cwd: valid.cwd,
      codeCommit: inspected.commit,
      codeDirty: inspected.dirty,
      datasetId: valid.datasetId,
      seed: valid.seed,
      epochs: valid.epochs,
      learningRates: valid.learningRates,
      maxDurationMs: valid.maxDurationMs,
      preferDevice: valid.preferDevice,
    };
    const inputDigest = computeExperimentDigest(specWithoutDigest);

    const existing = this.deps.store.getExperimentByRequestId(valid.requestId);
    if (existing) {
      if (existing.spec.inputDigest !== inputDigest) {
        throw new Error('请求 ID 已用于另一项实验参数或代码基线。');
      }
      return existing;
    }

    const experimentId = `exp_${crypto.randomUUID().slice(0, 12)}`;
    const now = nowIso();
    const spec: ExperimentRunSpec = { ...specWithoutDigest, inputDigest };
    const expiresAt = options?.expiresAt ?? new Date(Date.now() + 30 * 60_000).toISOString();

    const { approval, promise } = approvalGate.request({
      sessionId: experimentId,
      address: { hostId: this.deps.hubHostId, harness: 'codex', sessionId: experimentId },
      title: `双学习率对比实验 · ${valid.hostId}`,
      description: `数据集 ${valid.datasetId} · seed=${valid.seed} · epochs=${valid.epochs} · LR=[${valid.learningRates[0]}, ${valid.learningRates[1]}] · commit=${inspected.commit.slice(0, 12)}${inspected.dirty ? ' (dirty)' : ''}`,
      commandOrAction: `dual-lr-mlp @ ${valid.hostId}:${valid.cwd} (${valid.preferDevice})`,
      risk: 'medium',
      planDigest: inputDigest,
      expiresAt,
      scopeKind: 'experiment',
      targetCommit: inspected.commit,
      boundMeta: {
        experimentId,
        requestId: valid.requestId,
        hostId: valid.hostId,
        codeCommit: inspected.commit,
        inputDigest,
        datasetId: valid.datasetId,
        learningRates: JSON.stringify(valid.learningRates),
        seed: String(valid.seed),
        epochs: String(valid.epochs),
      },
    });

    const experiment: ExperimentComparison = {
      experimentId,
      requestId: valid.requestId,
      spec,
      gpuProbe: gpuStatus,
      approvalId: approval.id,
      status: 'awaiting_approval',
      trials: createInitialTrials(valid.learningRates, valid.epochs),
      comparable: false,
      incomparableReason: '等待用户审批后执行。',
      createdAt: now,
      updatedAt: now,
    };
    this.deps.store.saveExperiment(experiment);
    this.deps.publish?.(experiment);

    void promise.then(async ({ decision }) => {
      const current = this.deps.store.getExperiment(experimentId) ?? experiment;
      if (current.status !== 'awaiting_approval') return;
      if (decision === 'deny') {
        const denied = evaluateComparability({
          ...current,
          status: 'denied',
          incomparableReason: '用户拒绝执行实验。',
          updatedAt: nowIso(),
        });
        this.deps.store.saveExperiment(denied);
        this.deps.publish?.(denied);
        return;
      }

      try {
        approvalGate.verifyValidApproval(approval.id, inputDigest);
      } catch (err) {
        const failed = evaluateComparability({
          ...current,
          status: 'failed',
          incomparableReason: err instanceof Error ? err.message : String(err),
          updatedAt: nowIso(),
        });
        this.deps.store.saveExperiment(failed);
        this.deps.publish?.(failed);
        return;
      }

      const running = this.deps.store.withTransaction(() => {
        const latest = this.deps.store.getExperiment(experimentId) ?? current;
        if (latest.status !== 'awaiting_approval') return null;
        const next: ExperimentComparison = {
          ...latest,
          status: 'running',
          incomparableReason: '实验正在执行中。',
          updatedAt: nowIso(),
        };
        this.deps.store.saveExperiment(next);
        return next;
      });
      if (!running) return;
      this.deps.publish?.(running);

      if (!this.deps.dispatchStart) return;
      try {
        const remote = await this.deps.dispatchStart(valid.hostId, {
          experimentId,
          input: req,
          commit: inspected.commit,
          dirty: inspected.dirty,
          inputDigest,
          gpuProbeOverride: options?.gpuProbeOverride,
        });
        this.acceptUpdate(remote);
      } catch (err) {
        const latest = this.deps.store.getExperiment(experimentId) ?? running;
        if (TERMINAL_EXPERIMENT_STATUSES.has(latest.status)) return;
        const reconciled: ExperimentComparison = {
          ...latest,
          status: 'needs_reconcile',
          comparable: false,
          winnerLr: undefined,
          incomparableReason: `派发或回传异常，需核对执行端状态：${err instanceof Error ? err.message : String(err)}`,
          updatedAt: nowIso(),
        };
        this.deps.store.saveExperiment(reconciled);
        this.deps.publish?.(reconciled);
      }
    }).catch(err => {
      const current = this.deps.store.getExperiment(experimentId) ?? experiment;
      if (current.status !== 'awaiting_approval') return;
      const failed = evaluateComparability({
        ...current,
        status: 'failed',
        incomparableReason: err instanceof Error ? err.message : String(err),
        updatedAt: nowIso(),
      });
      this.deps.store.saveExperiment(failed);
      this.deps.publish?.(failed);
    });

    return experiment;
  }

  acceptUpdate(incoming: ExperimentComparison): ExperimentComparison | null {
    const existing = this.deps.store.getExperiment(incoming.experimentId);
    if (!existing) return null;
    if (existing.requestId !== incoming.requestId || existing.spec.inputDigest !== incoming.spec.inputDigest) {
      return null;
    }
    if (existing.status === 'denied' || existing.status === 'cancelled') {
      return existing;
    }
    if (Buffer.byteLength(JSON.stringify(incoming), 'utf8') > MAX_ARTIFACT_BYTES) {
      const oversized = evaluateComparability({
        ...existing,
        status: 'failed',
        incomparableReason: '远端实验结果体积超过 1 MiB 限制，已拒绝入库。',
        updatedAt: nowIso(),
      });
      this.deps.store.saveExperiment(oversized);
      this.deps.publish?.(oversized);
      return oversized;
    }

    const normalized = evaluateComparability({
      ...incoming,
      approvalId: existing.approvalId ?? incoming.approvalId,
      updatedAt: nowIso(),
    });
    this.deps.store.saveExperiment(normalized);
    this.deps.publish?.(normalized);
    return normalized;
  }

  async cancel(experimentId: string): Promise<ExperimentComparison> {
    const existing = this.deps.store.getExperiment(experimentId);
    if (!existing) {
      throw new Error(`未找到实验记录：${experimentId}`);
    }
    if (TERMINAL_EXPERIMENT_STATUSES.has(existing.status)) {
      return existing;
    }
    if (existing.status === 'running' && this.deps.cancelRemote) {
      await this.deps.cancelRemote(existing.spec.hostId, experimentId).catch(() => {});
    }
    const trials: [LrTrialMetrics, LrTrialMetrics] = [
      existing.trials[0].status === 'completed' ? existing.trials[0] : { ...existing.trials[0], status: 'cancelled' },
      existing.trials[1].status === 'completed' ? existing.trials[1] : { ...existing.trials[1], status: 'cancelled' },
    ];
    const cancelled = evaluateComparability({
      ...existing,
      status: 'cancelled',
      trials,
      incomparableReason: '实验已取消。',
      updatedAt: nowIso(),
    });
    this.deps.store.saveExperiment(cancelled);
    this.deps.publish?.(cancelled);
    return cancelled;
  }

  async reconcileOnReconnect(
    hostId: string,
    fetchRemoteExperiment: (hostId: string, experimentId: string) => Promise<ExperimentComparison | null | undefined>,
  ): Promise<ExperimentComparison[]> {
    const updated: ExperimentComparison[] = [];
    for (const exp of this.deps.store.listExperiments(-1)) {
      if (exp.spec.hostId !== hostId) continue;
      if (exp.status !== 'running' && exp.status !== 'needs_reconcile') continue;

      const remote = await fetchRemoteExperiment(hostId, exp.experimentId).catch(() => undefined);
      if (
        remote &&
        remote.experimentId === exp.experimentId &&
        remote.requestId === exp.requestId &&
        remote.spec.inputDigest === exp.spec.inputDigest
      ) {
        const accepted = this.acceptUpdate(remote);
        if (accepted) updated.push(accepted);
      } else {
        const reconciled = evaluateComparability({
          ...exp,
          status: 'needs_reconcile',
          incomparableReason: '执行端重连后未找到匹配的实验运行记录，需要人工核对，禁止自动重跑。',
          updatedAt: nowIso(),
        });
        this.deps.store.saveExperiment(reconciled);
        this.deps.publish?.(reconciled);
        updated.push(reconciled);
      }
    }
    return updated;
  }
}

export class ExperimentRunner {
  private readonly active = new Map<string, { controller: AbortController; promise: Promise<void> }>();

  constructor(
    private readonly hostId: string,
    private readonly store: SqliteStore,
    private readonly publish?: (exp: ExperimentComparison) => void,
    private readonly options?: ExperimentRunnerOptions,
  ) {
    // Never relaunch or leave stale running states after daemon restart.
    for (const exp of this.store.listExperiments(-1)) {
      if (exp.spec.hostId !== this.hostId || exp.status !== 'running') continue;
      const trials: [LrTrialMetrics, LrTrialMetrics] = [
        exp.trials[0].status === 'running' || exp.trials[0].status === 'pending'
          ? { ...exp.trials[0], status: 'interrupted', error: '执行服务已重启，试验中断。' }
          : exp.trials[0],
        exp.trials[1].status === 'running' || exp.trials[1].status === 'pending'
          ? { ...exp.trials[1], status: 'interrupted', error: '执行服务已重启，试验中断。' }
          : exp.trials[1],
      ];
      const next = evaluateComparability({
        ...exp,
        status: 'needs_reconcile',
        trials,
        incomparableReason: '执行服务已重启，原运行中断，禁止自动重跑。',
        updatedAt: nowIso(),
      });
      this.store.saveExperiment(next);
    }
  }

  get(experimentId: string): ExperimentComparison | null {
    return this.store.getExperiment(experimentId);
  }

  async start(payload: StartExperimentPayload): Promise<ExperimentComparison> {
    if (!payload || typeof payload.experimentId !== 'string' || !/^exp_[a-zA-Z0-9_-]{1,100}$/.test(payload.experimentId)) {
      throw new Error('无效的实验 ID。');
    }
    const valid = validateExperimentInput(payload.input);
    if (valid.hostId !== this.hostId) {
      throw new Error('实验目标主机与当前执行节点不匹配。');
    }
    if (typeof payload.commit !== 'string' || !payload.commit.trim() || /^0+$/.test(payload.commit.trim())) {
      throw new Error('缺少有效的代码提交基线。');
    }
    const expectedSpec: Omit<ExperimentRunSpec, 'inputDigest'> = {
      templateId: 'dual-lr-mlp',
      hostId: valid.hostId,
      cwd: valid.cwd,
      codeCommit: payload.commit.trim(),
      codeDirty: Boolean(payload.dirty),
      datasetId: valid.datasetId,
      seed: valid.seed,
      epochs: valid.epochs,
      learningRates: valid.learningRates,
      maxDurationMs: valid.maxDurationMs,
      preferDevice: valid.preferDevice,
    };
    const expectedDigest = computeExperimentDigest(expectedSpec);
    if (payload.inputDigest !== expectedDigest) {
      throw new Error('实验输入摘要校验失败。');
    }

    const gpuStatus = payload.gpuProbeOverride !== undefined
      ? await probeGpu(payload.gpuProbeOverride)
      : this.options?.probeGpu
        ? await this.options.probeGpu()
        : await probeGpu();
    assertGpuUsable(valid.preferDevice, gpuStatus);

    const claim = this.store.withTransaction(() => {
      const existingById = this.store.getExperiment(payload.experimentId);
      if (existingById) {
        return { claimed: false as const, existing: existingById };
      }
      const existingByReq = this.store.getExperimentByRequestId(valid.requestId);
      if (existingByReq) {
        return { claimed: false as const, existing: existingByReq };
      }
      const now = nowIso();
      const exp: ExperimentComparison = {
        experimentId: payload.experimentId,
        requestId: valid.requestId,
        spec: { ...expectedSpec, inputDigest: expectedDigest },
        gpuProbe: gpuStatus,
        status: 'running',
        trials: createInitialTrials(valid.learningRates, valid.epochs),
        comparable: false,
        incomparableReason: '实验正在执行中。',
        createdAt: now,
        updatedAt: now,
      };
      this.store.saveExperiment(exp);
      return { claimed: true as const, exp };
    });

    if (!claim.claimed) {
      if (claim.existing.spec.inputDigest !== expectedDigest || claim.existing.experimentId !== payload.experimentId) {
        throw new Error('实验 ID 或请求 ID 已用于其他实验配置。');
      }
      return claim.existing;
    }

    this.publish?.(claim.exp);
    const controller = new AbortController();
    const promise = this.executeSerial(claim.exp, controller.signal).finally(() => {
      this.active.delete(claim.exp.experimentId);
    });
    this.active.set(claim.exp.experimentId, { controller, promise });
    return claim.exp;
  }

  private writeLocalLog(experimentId: string, trialIndex: 0 | 1, line: string): void {
    if (!this.options?.logDir) return;
    try {
      const dir = path.join(this.options.logDir, 'experiment-logs');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(dir, `${experimentId}-trial-${trialIndex}.jsonl`), line + '\n', 'utf8');
    } catch {
      // Local diagnostic logs are best-effort and stay on the executing host.
    }
  }

  private async runSingleTrial(
    exp: ExperimentComparison,
    trialIndex: 0 | 1,
    signal: AbortSignal,
  ): Promise<LrTrialMetrics> {
    const lr = exp.spec.learningRates[trialIndex];
    const base: LrTrialMetrics = {
      trialIndex,
      learningRate: lr,
      status: 'running',
      epochsRequested: exp.spec.epochs,
      epochsCompleted: 0,
      lossCurve: [],
      elapsedMs: 0,
    };
    const startedAt = performance.now();
    const entry = new URL(import.meta.url.endsWith('.ts') ? './dualLrTrain.ts' : './dualLrTrain.js', import.meta.url);

    return new Promise<LrTrialMetrics>(resolve => {
      if (signal.aborted) {
        resolve({ ...base, status: 'cancelled', error: '实验已取消。' });
        return;
      }

      const child = spawn(process.execPath, [fileURLToPath(entry)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let timedOut = false;
      let cancelled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let finalResult: DualLrTrainResult | undefined;

      const terminateChild = () => {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
        if (process.platform === 'win32') {
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, err => {
            if (err) child.kill();
          });
          return;
        }
        child.kill('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 1500).unref();
      };

      const onAbort = () => {
        cancelled = true;
        terminateChild();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, exp.spec.maxDurationMs);

      const handleLine = (line: string) => {
        this.writeLocalLog(exp.experimentId, trialIndex, line);
        try {
          const msg = JSON.parse(line) as
            | { type: 'progress'; epoch: number; loss: number }
            | DualLrTrainResult;
          if (msg.type === 'progress' && Number.isInteger(msg.epoch) && Number.isFinite(msg.loss)) {
            base.epochsCompleted = msg.epoch;
            base.lossCurve.push(msg.loss);
          } else if (msg.type === 'result') {
            finalResult = msg;
          }
        } catch {
          // Ignore malformed stdout lines; final validation catches missing result.
        }
      };

      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdoutBuf += chunk;
        let nl = stdoutBuf.indexOf('\n');
        while (nl !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (line) handleLine(line);
          nl = stdoutBuf.indexOf('\n');
        }
      });

      child.stderr.setEncoding('utf8').on('data', chunk => {
        if (stderrBuf.length < 4096) stderrBuf += chunk;
      });

      child.on('error', err => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve({
          ...base,
          status: 'failed',
          elapsedMs: Math.round(performance.now() - startedAt),
          error: err.message.slice(0, 500),
        });
      });

      child.on('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (stdoutBuf.trim()) handleLine(stdoutBuf.trim());
        const elapsedMs = Math.round(performance.now() - startedAt);

        if (cancelled || signal.aborted) {
          resolve({ ...base, status: 'cancelled', elapsedMs, error: '实验已取消。' });
          return;
        }
        if (timedOut || code === 124) {
          resolve({ ...base, status: 'timed_out', elapsedMs, error: '试验执行超时。' });
          return;
        }
        if (
          code !== 0 ||
          !finalResult ||
          finalResult.epochsCompleted !== exp.spec.epochs ||
          !Number.isFinite(finalResult.finalLoss) ||
          !Number.isFinite(finalResult.initialLoss) ||
          !Number.isFinite(finalResult.accuracy)
        ) {
          resolve({
            ...base,
            status: 'failed',
            elapsedMs,
            error: stderrBuf.trim().slice(0, 500) || '训练子进程未返回完整结果。',
          });
          return;
        }

        resolve({
          trialIndex,
          learningRate: lr,
          status: 'completed',
          epochsRequested: exp.spec.epochs,
          epochsCompleted: finalResult.epochsCompleted,
          lossCurve: finalResult.lossCurve,
          initialLoss: finalResult.initialLoss,
          finalLoss: finalResult.finalLoss,
          accuracy: finalResult.accuracy,
          elapsedMs: finalResult.elapsedMs,
          checksum: finalResult.checksum,
        });
      });

      child.stdin.end(JSON.stringify({
        datasetId: exp.spec.datasetId,
        seed: exp.spec.seed,
        epochs: exp.spec.epochs,
        learningRate: lr,
        maxDurationMs: exp.spec.maxDurationMs,
      }));
    });
  }

  private async executeSerial(exp: ExperimentComparison, signal: AbortSignal): Promise<void> {
    let current = { ...exp };

    const runningTrial0: LrTrialMetrics = { ...current.trials[0], status: 'running' };
    current = {
      ...current,
      trials: [runningTrial0, current.trials[1]],
      updatedAt: nowIso(),
    };
    this.store.saveExperiment(current);
    this.publish?.(current);

    const trial0 = await this.runSingleTrial(current, 0, signal);

    if (trial0.status === 'cancelled' || signal.aborted) {
      const trial1: LrTrialMetrics = { ...current.trials[1], status: 'cancelled', error: '实验已取消。' };
      const cancelled = evaluateComparability({
        ...current,
        status: 'cancelled',
        trials: [trial0, trial1],
        incomparableReason: '实验在执行过程中被取消。',
        updatedAt: nowIso(),
      });
      cancelled.summary = buildCompactSummary(cancelled);
      this.store.saveExperiment(cancelled);
      this.publish?.(cancelled);
      return;
    }

    const runningTrial1: LrTrialMetrics = { ...current.trials[1], status: 'running' };
    current = {
      ...current,
      trials: [trial0, runningTrial1],
      updatedAt: nowIso(),
    };
    this.store.saveExperiment(current);
    this.publish?.(current);

    const trial1 = await this.runSingleTrial(current, 1, signal);

    let finalStatus: ExperimentComparison['status'];
    if (trial0.status === 'completed' && trial1.status === 'completed') {
      finalStatus = 'completed';
    } else if (trial1.status === 'cancelled' || signal.aborted) {
      finalStatus = 'cancelled';
    } else if (trial0.status === 'completed' || trial1.status === 'completed') {
      finalStatus = 'partial';
    } else {
      finalStatus = 'failed';
    }

    const artifactDigest = crypto
      .createHash('sha256')
      .update(JSON.stringify({
        experimentId: current.experimentId,
        spec: current.spec,
        trials: [
          { checksum: trial0.checksum, finalLoss: trial0.finalLoss, status: trial0.status },
          { checksum: trial1.checksum, finalLoss: trial1.finalLoss, status: trial1.status },
        ],
      }))
      .digest('hex');

    let finished = evaluateComparability({
      ...current,
      status: finalStatus,
      trials: [trial0, trial1],
      artifactDigest,
      updatedAt: nowIso(),
    });
    finished.summary = buildCompactSummary(finished);

    if (Buffer.byteLength(JSON.stringify(finished), 'utf8') > MAX_ARTIFACT_BYTES) {
      finished = evaluateComparability({
        ...finished,
        status: 'failed',
        trials: [
          { ...trial0, lossCurve: [] },
          { ...trial1, lossCurve: [] },
        ],
        incomparableReason: '实验输出体积超过 1 MiB 限制。',
      });
      finished.summary = buildCompactSummary(finished);
    }

    this.store.saveExperiment(finished);
    this.publish?.(finished);
  }

  async cancel(experimentId: string): Promise<ExperimentComparison | null> {
    const running = this.active.get(experimentId);
    if (running) {
      running.controller.abort();
      await running.promise;
      return this.store.getExperiment(experimentId);
    }
    const existing = this.store.getExperiment(experimentId);
    if (!existing) return null;
    if (TERMINAL_EXPERIMENT_STATUSES.has(existing.status)) return existing;

    const trials: [LrTrialMetrics, LrTrialMetrics] = [
      existing.trials[0].status === 'completed' ? existing.trials[0] : { ...existing.trials[0], status: 'cancelled' },
      existing.trials[1].status === 'completed' ? existing.trials[1] : { ...existing.trials[1], status: 'cancelled' },
    ];
    const cancelled = evaluateComparability({
      ...existing,
      status: 'cancelled',
      trials,
      incomparableReason: '实验已取消。',
      updatedAt: nowIso(),
    });
    cancelled.summary = buildCompactSummary(cancelled);
    this.store.saveExperiment(cancelled);
    this.publish?.(cancelled);
    return cancelled;
  }

  async close(): Promise<void> {
    for (const entry of this.active.values()) {
      entry.controller.abort();
    }
    await Promise.allSettled(Array.from(this.active.values(), e => e.promise));
  }
}
