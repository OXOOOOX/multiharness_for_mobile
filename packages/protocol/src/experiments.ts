export type ComputeTemplateId = 'train-smoke' | 'dual-lr-mlp';

export type GpuProbeStatus = 'cpu_only' | 'gpu_ready' | 'gpu_busy' | 'gpu_offline';

export interface ExperimentRunSpec {
  templateId: ComputeTemplateId;
  hostId: string;
  cwd: string;
  codeCommit: string;
  codeDirty: boolean;
  datasetId: string;
  inputDigest: string;
  seed: number;
  epochs: number;
  learningRates: [number, number];
  maxDurationMs: number;
  preferDevice: 'cpu' | 'gpu';
}

export interface LrTrialMetrics {
  trialIndex: 0 | 1;
  learningRate: number;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted' | 'needs_reconcile';
  epochsRequested: number;
  epochsCompleted: number;
  lossCurve: number[];
  initialLoss?: number;
  finalLoss?: number;
  accuracy?: number;
  elapsedMs: number;
  checksum?: string;
  error?: string;
}

export interface ExperimentComparison {
  experimentId: string;
  requestId: string;
  spec: ExperimentRunSpec;
  gpuProbe: GpuProbeStatus;
  approvalId?: string;
  status: 'awaiting_approval' | 'denied' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'needs_reconcile';
  trials: [LrTrialMetrics, LrTrialMetrics];
  comparable: boolean;
  incomparableReason?: string;
  winnerLr?: number;
  summary?: string;
  artifactDigest?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitExperimentInput {
  requestId: string;
  hostId: string;
  cwd: string;
  datasetId?: string;
  seed?: number;
  epochs?: number;
  learningRates: [number, number];
  maxDurationMs?: number;
  preferDevice?: 'cpu' | 'gpu';
}
