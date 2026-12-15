import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ExperimentComparison } from '@multiharness/protocol';
import { createDaemon } from '../../src/index.js';
import { trainDualLrMlp } from '../../src/runtime/dualLrTrain.js';
import { evaluateComparability } from '../../src/runtime/experiments.js';

const execFileAsync = promisify(execFile);

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function initTempGitRepo(repoDir: string): Promise<string> {
  fs.mkdirSync(repoDir, { recursive: true });
  await git(repoDir, ['init']);
  await git(repoDir, ['config', 'user.email', 'sim@example.local']);
  await git(repoDir, ['config', 'user.name', 'Sim User']);
  fs.writeFileSync(path.join(repoDir, 'train.py'), 'print("dual-lr-mlp")\n', 'utf8');
  await git(repoDir, ['add', 'train.py']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

test('S12: 2-process mac-sim Hub + bbk-sim Spoke dual-LR CPU MLP experiment, reconnect reconciliation, cancel, timeout, commit drift, and GPU gates', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sim-s12-'));
  const hubDir = path.join(root, 'mac-hub');
  const spokeDir = path.join(root, 'bbk-spoke');
  const bbkRepo = path.join(root, 'bbk-repo');
  const initialCommit = await initTempGitRepo(bbkRepo);

  const clusterCred = ['sim', 's12', 'cluster', 'cred'].join('-');
  const hub = await createDaemon({
    mode: 'hub-only',
    port: 0,
    host: '127.0.0.1',
    dataDir: hubDir,
    token: clusterCred,
    hostId: 'mac-sim',
    hostName: 'Mac Sim Hub',
  });

  const spoke = await createDaemon({
    mode: 'spoke',
    hubUrl: `ws://127.0.0.1:${hub.port}/ws/daemon`,
    dataDir: spokeDir,
    token: clusterCred,
    hostId: 'bbk-sim',
    hostName: 'BBK Sim Spoke',
    nativeRoot: root,
    nativeCwd: bbkRepo,
  });

  t.after(async () => {
    await spoke.close();
    await hub.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await waitFor(() => hub.wsHub!.hasSpoke('bbk-sim'));
  const baseUrl = `http://127.0.0.1:${hub.port}`;
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${clusterCred}`,
  };

  // Verify Hub syncs remote Spoke capabilities into capabilityRegistry upon registration
  const capsRes = await fetch(`${baseUrl}/api/capabilities?hostId=bbk-sim`, {
    headers: { Authorization: `Bearer ${clusterCred}` },
  });
  assert.equal(capsRes.status, 200);
  const capsBody = (await capsRes.json()) as { capabilities: Array<{ hostId: string; source: string }> };
  assert.ok(capsBody.capabilities.length > 0, 'Expected Hub capabilityRegistry to sync bbk-sim capabilities');
  assert.ok(capsBody.capabilities.every(c => c.hostId === 'bbk-sim'));

  // 1. Run dual-LR [0.05, 0.2] on synth-xor-v1 via real Hub -> Spoke -> dualLrTrain child process
  const submitRes = await fetch(`${baseUrl}/api/experiments`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      requestId: 'exp-s12-run-1',
      hostId: 'bbk-sim',
      cwd: bbkRepo,
      datasetId: 'synth-xor-v1',
      seed: 42,
      epochs: 30,
      learningRates: [0.05, 0.2],
      maxDurationMs: 15_000,
      preferDevice: 'cpu',
    }),
  });
  assert.equal(submitRes.status, 202);
  const submitted = ((await submitRes.json()) as { experiment: ExperimentComparison }).experiment;
  assert.equal(submitted.status, 'awaiting_approval');
  assert.equal(submitted.spec.codeCommit, initialCommit);
  assert.ok(submitted.approvalId);

  const approveRes = await fetch(`${baseUrl}/api/approvals/${submitted.approvalId}/resolve`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(approveRes.status, 200);

  await waitFor(() => hub.store.getExperiment(submitted.experimentId)?.status === 'completed');
  const completed = hub.store.getExperiment(submitted.experimentId)!;
  assert.equal(completed.comparable, true);
  assert.equal(completed.incomparableReason, undefined);
  assert.ok(completed.winnerLr === 0.05 || completed.winnerLr === 0.2);

  for (const trial of completed.trials) {
    assert.equal(trial.status, 'completed');
    assert.equal(trial.epochsCompleted, 30);
    assert.equal(trial.lossCurve.length, 30);
    assert.ok(trial.initialLoss !== undefined && trial.finalLoss !== undefined);
    assert.ok(trial.finalLoss! < trial.initialLoss!, `Expected loss to decrease for LR ${trial.learningRate}`);
    assert.ok(trial.checksum);
  }
  const expectedWinner =
    completed.trials[0].finalLoss! <= completed.trials[1].finalLoss!
      ? completed.trials[0].learningRate
      : completed.trials[1].learningRate;
  assert.equal(completed.winnerLr, expectedWinner);

  // Compact JSON only; dataset & weights stay on bbk-sim only
  const serialized = JSON.stringify(completed);
  assert.ok(Buffer.byteLength(serialized, 'utf8') < 64 * 1024);
  assert.equal('weights' in completed, false);
  assert.equal('samples' in completed, false);
  assert.equal('dataset' in completed, false);

  // 2. Disconnect / reconnect recovery without launching a second run
  const exp2Res = await fetch(`${baseUrl}/api/experiments`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      requestId: 'exp-s12-reconnect',
      hostId: 'bbk-sim',
      cwd: bbkRepo,
      datasetId: 'synth-xor-v1',
      seed: 7,
      epochs: 200,
      learningRates: [0.05, 0.2],
      maxDurationMs: 20_000,
      preferDevice: 'cpu',
    }),
  });
  assert.equal(exp2Res.status, 202);
  const exp2 = ((await exp2Res.json()) as { experiment: ExperimentComparison }).experiment;
  await fetch(`${baseUrl}/api/approvals/${exp2.approvalId}/resolve`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'approve' }),
  });

  await waitFor(() => spoke.experimentRunner.get(exp2.experimentId) !== null);
  await spoke.remoteBridge!.close();
  await waitFor(() => !hub.wsHub!.hasSpoke('bbk-sim'));

  // Wait for bbk-sim to finish locally while disconnected
  await waitFor(() => spoke.experimentRunner.get(exp2.experimentId)?.status === 'completed');
  // Verify only one run exists for this requestId on bbk-sim
  const spokeExpsForReq2 = spoke.store
    .listExperiments(-1)
    .filter(e => e.requestId === 'exp-s12-reconnect');
  assert.equal(spokeExpsForReq2.length, 1);

  // Reconnect bbk-sim -> Hub reconciles without starting a second run
  await spoke.remoteBridge!.start();
  await waitFor(() => hub.wsHub!.hasSpoke('bbk-sim'));
  await waitFor(() => hub.store.getExperiment(exp2.experimentId)?.status === 'completed');
  const reconciled = hub.store.getExperiment(exp2.experimentId)!;
  assert.equal(reconciled.comparable, true);
  assert.equal(
    spoke.store.listExperiments(-1).filter(e => e.requestId === 'exp-s12-reconnect').length,
    1,
  );

  // Also verify reconcileOnReconnect marks missing remote record as needs_reconcile without rerunning
  const fakeRunning: ExperimentComparison = {
    ...reconciled,
    experimentId: 'exp_missing_remote',
    requestId: 'exp-s12-missing-remote',
    status: 'running',
    comparable: false,
  };
  hub.store.saveExperiment(fakeRunning);
  const recList = await hub.experimentCoordinator.reconcileOnReconnect('bbk-sim', async () => null);
  assert.equal(recList.length, 1);
  assert.equal(recList[0].status, 'needs_reconcile');
  assert.equal(recList[0].comparable, false);

  // 3. Cancel stops run and forbids picking a winner
  const expCancelRes = await fetch(`${baseUrl}/api/experiments`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      requestId: 'exp-s12-cancel',
      hostId: 'bbk-sim',
      cwd: bbkRepo,
      datasetId: 'synth-xor-v1',
      seed: 9,
      epochs: 500,
      learningRates: [0.05, 0.2],
      maxDurationMs: 20_000,
      preferDevice: 'cpu',
    }),
  });
  const expCancel = ((await expCancelRes.json()) as { experiment: ExperimentComparison }).experiment;
  await fetch(`${baseUrl}/api/approvals/${expCancel.approvalId}/resolve`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'approve' }),
  });
  await waitFor(() => hub.store.getExperiment(expCancel.experimentId)?.status === 'running');
  const cancelHttp = await fetch(`${baseUrl}/api/experiments/${expCancel.experimentId}/cancel`, {
    method: 'POST',
    headers: authHeaders,
  });
  assert.equal(cancelHttp.status, 200);
  const cancelledExp = ((await cancelHttp.json()) as { experiment: ExperimentComparison }).experiment;
  assert.equal(cancelledExp.status, 'cancelled');
  assert.equal(cancelledExp.comparable, false);
  assert.equal(cancelledExp.winnerLr, undefined);

  // 4. Timeout: dualLrTrain throws timedOut / exits 124, and timed_out trial is incomparable
  assert.throws(
    () =>
      trainDualLrMlp({
        datasetId: 'synth-xor-v1',
        seed: 42,
        epochs: 10,
        learningRate: 0.1,
        maxDurationMs: -1,
      }),
    (err: Error & { timedOut?: boolean }) => err.timedOut === true,
  );

  const trainScriptPath = fileURLToPath(
    new URL('../../src/runtime/dualLrTrain.ts', import.meta.url),
  );
  const tsxCli = path.resolve(path.dirname(trainScriptPath), '../../../..', 'node_modules/tsx/dist/cli.mjs');
  const timeoutExitCode = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, trainScriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.on('error', reject);
    child.on('close', code => resolve(code));
    child.stdin.end(
      JSON.stringify({
        datasetId: 'synth-xor-v1',
        seed: 42,
        epochs: 10,
        learningRate: 0.1,
        maxDurationMs: -1,
      }),
    );
  });
  assert.equal(timeoutExitCode, 124);

  const timedOutComp = evaluateComparability({
    ...completed,
    status: 'partial',
    trials: [completed.trials[0], { ...completed.trials[1], status: 'timed_out', error: '试验执行超时。' }],
  });
  assert.equal(timedOutComp.comparable, false);
  assert.equal(timedOutComp.winnerLr, undefined);

  // 5. Commit drift: advancing HEAD causes same requestId reuse to fail & drifted status stays incomparable
  fs.writeFileSync(path.join(bbkRepo, 'train.py'), 'print("drifted")\n', 'utf8');
  await git(bbkRepo, ['add', 'train.py']);
  const driftedCommit = await (async () => {
    await git(bbkRepo, ['commit', '-m', 'drift commit']);
    return git(bbkRepo, ['rev-parse', 'HEAD']);
  })();
  assert.notEqual(driftedCommit, initialCommit);

  const driftSubmitRes = await fetch(`${baseUrl}/api/experiments`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      requestId: 'exp-s12-run-1',
      hostId: 'bbk-sim',
      cwd: bbkRepo,
      datasetId: 'synth-xor-v1',
      seed: 42,
      epochs: 30,
      learningRates: [0.05, 0.2],
      maxDurationMs: 15_000,
      preferDevice: 'cpu',
    }),
  });
  assert.equal(driftSubmitRes.status, 400);

  const driftedEval = evaluateComparability({
    ...completed,
    status: 'needs_reconcile',
    incomparableReason: '代码提交基线发生漂移，结果不可比较。',
  });
  assert.equal(driftedEval.comparable, false);
  assert.ok(driftedEval.incomparableReason);
  assert.equal(driftedEval.winnerLr, undefined);

  // 6. gpu_busy / gpu_offline / cpu_only rejection when preferDevice === 'gpu'
  for (const gpuState of ['gpu_busy', 'gpu_offline', 'cpu_only'] as const) {
    await assert.rejects(
      () =>
        hub.experimentCoordinator.submit(
          {
            requestId: `exp-s12-${gpuState}`,
            hostId: 'bbk-sim',
            cwd: bbkRepo,
            learningRates: [0.05, 0.2],
            preferDevice: 'gpu',
          },
          async () => ({ commit: driftedCommit, dirty: false }),
          hub.approvalGate,
          { gpuProbeOverride: gpuState },
        ),
      /GPU|CPU/,
    );
  }
});
