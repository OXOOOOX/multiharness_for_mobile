import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type DualLrDatasetId = 'synth-xor-v1' | 'synth-quad-v1';

export interface DualLrTrainInput {
  datasetId: DualLrDatasetId;
  seed: number;
  epochs: number;
  learningRate: number;
  maxDurationMs?: number;
}

export interface DualLrTrainResult {
  type: 'result';
  epochsCompleted: number;
  initialLoss: number;
  finalLoss: number;
  accuracy: number;
  lossCurve: number[];
  elapsedMs: number;
  checksum: string;
}

export interface SyntheticSample {
  x1: number;
  x2: number;
  y: number;
}

const HIDDEN_SIZE = 6;
const SAMPLE_COUNT = 64;

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateSyntheticDataset(datasetId: DualLrDatasetId, seed: number): SyntheticSample[] {
  const rng = mulberry32(seed);
  const samples: SyntheticSample[] = [];
  if (datasetId === 'synth-xor-v1') {
    const centers: Array<[number, number, number]> = [
      [1, 1, 0],
      [-1, -1, 0],
      [1, -1, 1],
      [-1, 1, 1],
    ];
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      const [cx, cy, label] = centers[i % centers.length];
      const jitterX = (rng() - 0.5) * 0.5;
      const jitterY = (rng() - 0.5) * 0.5;
      samples.push({ x1: cx + jitterX, x2: cy + jitterY, y: label });
    }
    return samples;
  }
  if (datasetId === 'synth-quad-v1') {
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      const x1 = (rng() * 2 - 1) * 1.4;
      const x2 = (rng() * 2 - 1) * 1.4;
      const y = x1 * x1 + x2 * x2 < 1.0 ? 1 : 0;
      samples.push({ x1, x2, y });
    }
    return samples;
  }
  throw new Error(`Unsupported datasetId: ${String(datasetId)}`);
}

function sigmoid(z: number): number {
  const clamped = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-clamped));
}

function roundMetric(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function trainDualLrMlp(
  input: DualLrTrainInput,
  onProgress?: (epoch: number, loss: number) => void,
): DualLrTrainResult {
  if (input.datasetId !== 'synth-xor-v1' && input.datasetId !== 'synth-quad-v1') {
    throw new Error('数据集仅支持 synth-xor-v1 或 synth-quad-v1。');
  }
  if (!Number.isInteger(input.epochs) || input.epochs < 1 || input.epochs > 500) {
    throw new Error('训练轮次 epochs 必须为 1 到 500 之间的整数。');
  }
  if (!Number.isFinite(input.learningRate) || input.learningRate <= 0 || input.learningRate > 10) {
    throw new Error('学习率 learningRate 必须为正数且不超过 10。');
  }
  if (!Number.isFinite(input.seed)) {
    throw new Error('随机种子 seed 无效。');
  }

  const maxDurationMs = input.maxDurationMs ?? 30_000;
  const startTime = performance.now();
  const samples = generateSyntheticDataset(input.datasetId, input.seed);
  const initRng = mulberry32((input.seed ^ 0x9e3779b9) >>> 0);

  const w1: Array<[number, number]> = [];
  const b1: number[] = [];
  const w2: number[] = [];
  for (let j = 0; j < HIDDEN_SIZE; j++) {
    w1.push([(initRng() * 2 - 1) * 0.8, (initRng() * 2 - 1) * 0.8]);
    b1.push(0);
    w2.push((initRng() * 2 - 1) * 0.8);
  }
  let b2 = 0;

  const evaluate = (): { loss: number; accuracy: number } => {
    let totalLoss = 0;
    let correct = 0;
    for (const sample of samples) {
      let z2 = b2;
      for (let j = 0; j < HIDDEN_SIZE; j++) {
        const h = Math.tanh(w1[j][0] * sample.x1 + w1[j][1] * sample.x2 + b1[j]);
        z2 += w2[j] * h;
      }
      const pred = sigmoid(z2);
      const err = pred - sample.y;
      totalLoss += err * err;
      if ((pred >= 0.5 ? 1 : 0) === sample.y) correct++;
    }
    return {
      loss: roundMetric(totalLoss / samples.length),
      accuracy: roundMetric(correct / samples.length),
    };
  };

  const initialLoss = evaluate().loss;
  const lossCurve: number[] = [];
  let epochsCompleted = 0;

  for (let epoch = 1; epoch <= input.epochs; epoch++) {
    if (performance.now() - startTime > maxDurationMs) {
      throw Object.assign(new Error('训练超时，已中止。'), { timedOut: true });
    }

    const gradW1: Array<[number, number]> = Array.from({ length: HIDDEN_SIZE }, () => [0, 0]);
    const gradB1 = new Array<number>(HIDDEN_SIZE).fill(0);
    const gradW2 = new Array<number>(HIDDEN_SIZE).fill(0);
    let gradB2 = 0;
    const invN = 1 / samples.length;

    for (const sample of samples) {
      const hidden = new Array<number>(HIDDEN_SIZE);
      let z2 = b2;
      for (let j = 0; j < HIDDEN_SIZE; j++) {
        const h = Math.tanh(w1[j][0] * sample.x1 + w1[j][1] * sample.x2 + b1[j]);
        hidden[j] = h;
        z2 += w2[j] * h;
      }
      const pred = sigmoid(z2);
      const dLossDz2 = 2 * (pred - sample.y) * invN * pred * (1 - pred);
      gradB2 += dLossDz2;
      for (let j = 0; j < HIDDEN_SIZE; j++) {
        gradW2[j] += dLossDz2 * hidden[j];
        const dLossDz1 = dLossDz2 * w2[j] * (1 - hidden[j] * hidden[j]);
        gradB1[j] += dLossDz1;
        gradW1[j][0] += dLossDz1 * sample.x1;
        gradW1[j][1] += dLossDz1 * sample.x2;
      }
    }

    for (let j = 0; j < HIDDEN_SIZE; j++) {
      w1[j][0] -= input.learningRate * gradW1[j][0];
      w1[j][1] -= input.learningRate * gradW1[j][1];
      b1[j] -= input.learningRate * gradB1[j];
      w2[j] -= input.learningRate * gradW2[j];
    }
    b2 -= input.learningRate * gradB2;

    const metrics = evaluate();
    if (!Number.isFinite(metrics.loss)) {
      throw new Error('训练过程中出现无效损失值。');
    }
    epochsCompleted = epoch;
    lossCurve.push(metrics.loss);
    onProgress?.(epoch, metrics.loss);
  }

  const finalMetrics = evaluate();
  let weightNormSq = b2 * b2;
  for (let j = 0; j < HIDDEN_SIZE; j++) {
    weightNormSq += w1[j][0] * w1[j][0] + w1[j][1] * w1[j][1] + b1[j] * b1[j] + w2[j] * w2[j];
  }
  const checksum = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      datasetId: input.datasetId,
      seed: input.seed,
      epochsCompleted,
      learningRate: input.learningRate,
      initialLoss,
      finalLoss: finalMetrics.loss,
      accuracy: finalMetrics.accuracy,
      weightNorm: roundMetric(Math.sqrt(weightNormSq)),
    }))
    .digest('hex');

  return {
    type: 'result',
    epochsCompleted,
    initialLoss,
    finalLoss: finalMetrics.loss,
    accuracy: finalMetrics.accuracy,
    lossCurve,
    elapsedMs: Math.max(1, Math.round(performance.now() - startTime)),
    checksum,
  };
}

function isMainEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainEntry()) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    try {
      const parsed = JSON.parse(raw) as DualLrTrainInput;
      const result = trainDualLrMlp(parsed, (epoch, loss) => {
        process.stdout.write(JSON.stringify({ type: 'progress', epoch, loss }) + '\n');
      });
      process.stdout.write(JSON.stringify(result) + '\n');
    } catch (err) {
      const timedOut = Boolean((err as { timedOut?: boolean })?.timedOut);
      process.stderr.write((err instanceof Error ? err.message : String(err)) + '\n');
      process.exit(timedOut ? 124 : 1);
    }
  });
}
