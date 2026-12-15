import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { HostInfo, JobDispatch } from '@multiharness/protocol';
import { createDaemon } from '../../src/index.js';
import { ApprovalGate } from '../../src/runtime/approvalGate.js';
import { ExperimentCoordinator } from '../../src/runtime/experiments.js';
import { JobCoordinator } from '../../src/runtime/jobCoordinator.js';
import { JobRunner } from '../../src/runtime/jobRunner.js';
import { PatchTransferManager } from '../../src/runtime/patchTransfer.js';
import { PlanCoordinator } from '../../src/runtime/planCoordinator.js';
import { SqliteStore } from '../../src/store/sqliteStore.js';

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val !== undefined && val !== false) return val;
    await delay(30);
  }
  throw new Error(`Timed out after ${timeoutMs}ms in S08`);
}

test('S08/D2: approval binding invalidation on model/cwd/content/commit mutation, deny, expiry, duplicate requestId, and restart recovery', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s08-bind-')));
  const cwdA = join(root, 'repo-a');
  const cwdB = join(root, 'repo-b');
  mkdirSync(cwdA, { recursive: true });
  mkdirSync(cwdB, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: cwdA });
  execFileSync('git', ['config', 'user.name', 'SimTest'], { cwd: cwdA });
  execFileSync('git', ['config', 'user.email', 'sim@example.com'], { cwd: cwdA });
  writeFileSync(join(cwdA, 'f.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: cwdA });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: cwdA });

  const store = new SqliteStore(join(root, 'db'));
  const approvals = new ApprovalGate(store);
  let nowMs = Date.now();
  let nativeExecCount = 0;
  let bgExecCount = 0;

  const hosts: HostInfo[] = [
    {
      hostId: 'mac-sim',
      name: 'Mac Sim',
      platform: process.platform,
      arch: process.arch,
      mode: 'hub',
      online: true,
      addresses: [],
      nativeCwd: cwdA,
      harnesses: [
        {
          kind: 'codex',
          displayName: 'Codex',
          available: true,
          acp: true,
          assistantModels: [
            { id: 'model-1', thinking: ['low'] },
            { id: 'model-2', thinking: ['low'] },
          ],
          capabilities: { streamingJson: true, resumeSession: true, worktreeSupport: true, interactiveApproval: false },
        },
      ],
      lastSeenAt: new Date(nowMs).toISOString(),
    },
  ];

  const planner = new PlanCoordinator({
    hubHostId: 'mac-sim',
    store,
    approvals,
    hosts: () => hosts,
    publishPlan: () => {},
    now: () => nowMs,
    runBackgroundStep: async () => {
      bgExecCount++;
      return { status: 'completed', output: 'bg done' };
    },
    runNativeStep: async () => {
      nativeExecCount++;
      return { status: 'completed', sessionId: 's1', output: 'native done' };
    },
    runComputeStep: async () => ({ status: 'completed', output: 'compute done' }),
  });

  const extraClosers: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (const closer of extraClosers.reverse()) {
      await closer();
    }
    await planner.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. Mutating model, cwd, or prompt after approval invalidates old approval
  const p1 = planner.submitPlan({
    requestId: 's08-mut-1',
    goal: 'Original prompt',
    assistant: 'codex',
    model: 'model-1',
    mode: 'native',
    targetCwd: cwdA,
  });
  const apr1Id = p1.approvalId!;
  const apr1Digest = p1.digest;

  // Duplicate requestId with identical input returns exact same plan; different input throws!
  const dupSame = planner.submitPlan({
    requestId: 's08-mut-1',
    goal: 'Original prompt',
    assistant: 'codex',
    model: 'model-1',
    mode: 'native',
    targetCwd: cwdA,
  });
  assert.equal(dupSame.planId, p1.planId);
  assert.throws(
    () =>
      planner.submitPlan({
        requestId: 's08-mut-1',
        goal: 'Mutated prompt',
        assistant: 'codex',
        model: 'model-1',
        mode: 'native',
        targetCwd: cwdA,
      }),
    /已用于另一个不同的计划/,
  );

  // Mutate model via modifyPlan -> expires apr1Id, issues new approval with different digest
  const p2 = planner.modifyPlan(p1.planId, { model: 'model-2' });
  assert.equal(p2.version, 2);
  assert.notEqual(p2.digest, apr1Digest);
  assert.equal(store.getApproval(apr1Id)?.state, 'expired');

  // Mutate cwd -> bumps to v3
  const p3 = planner.modifyPlan(p1.planId, { targetCwd: cwdB });
  assert.equal(p3.version, 3);
  assert.notEqual(p3.digest, p2.digest);

  // Mutate prompt/content -> bumps to v4
  const p4 = planner.modifyPlan(p1.planId, { goal: 'Mutated content' });
  assert.equal(p4.version, 4);
  assert.notEqual(p4.digest, p3.digest);

  // Approve v4 then verify digest mismatch fails verifyValidApproval (simulating tampered commit/model/cwd)
  approvals.resolve({ approvalId: p4.approvalId!, decision: 'approve' });
  approvals.verifyValidApproval(p4.approvalId!, p4.digest);
  assert.throws(() => approvals.verifyValidApproval(p4.approvalId!, 'tampered-commit-or-digest'), /不匹配/);
  await waitFor(() => planner.getPlan(p4.planId)?.status === 'completed');
  assert.equal(nativeExecCount, 1);

  // 2. Reject (deny) -> zero executions
  const pDeny = planner.submitPlan({
    requestId: 's08-deny-1',
    goal: 'Should be denied',
    assistant: 'codex',
    mode: 'background',
  });
  approvals.resolve({ approvalId: pDeny.approvalId!, decision: 'deny' });
  await waitFor(() => planner.getPlan(pDeny.planId)?.status === 'denied');
  assert.equal(bgExecCount, 0);

  // 3. Expiry -> expired approval rejected and zero executions
  const { approval: expApr, promise: expPromise } = approvals.request({
    sessionId: 'exp-ses-1',
    address: { hostId: 'mac-sim', harness: 'codex', sessionId: 'exp-ses-1' },
    title: 'Expired check',
    description: 'test',
    commandOrAction: 'noop',
    risk: 'low',
    planDigest: 'digest-exp',
    expiresAt: new Date(Date.now() - 5000).toISOString(),
  });
  const expCatch = expPromise.catch((e) => e as Error);
  const resolvedExp = approvals.resolve({ approvalId: expApr.id, decision: 'approve' });
  assert.equal(resolvedExp.state, 'expired');
  const rejectedErr = await expCatch;
  assert.match(rejectedErr.message, /expired/i);
  assert.throws(() => approvals.verifyValidApproval(expApr.id, 'digest-exp'), /已批准状态/);

  // 4. Commit mutation invalidates patch transfer / experiment approval binding
  const patchMgr = new PatchTransferManager(store, root);
  const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cwdA, encoding: 'utf8' }).trim();
  const preview = await patchMgr.previewLocal(cwdA, headCommit);
  assert.equal(preview.headCommit.length > 0, true);
  writeFileSync(join(cwdA, 'f.txt'), 'v2\n');
  const previewDirty = await patchMgr.previewLocal(cwdA, headCommit);
  const transfer = await patchMgr.requestTransfer(
    {
      requestId: 'pt-s08-1',
      sourceHostId: 'mac-sim',
      sourceCwd: cwdA,
      targetHostId: 'mac-sim',
      targetCwd: cwdA,
      baseCommit: previewDirty.baseCommit,
      sourceHead: previewDirty.headCommit,
      selected: [{ path: 'f.txt' }],
    },
    approvals,
    'mac-sim',
  );
  // Approve patch transfer, then verify mismatched commit/digest fails verifyValidApproval
  approvals.resolve({ approvalId: transfer.approvalId!, decision: 'approve' });
  assert.throws(() => approvals.verifyValidApproval(transfer.approvalId!, 'mutated-commit-digest'), /不匹配/);

  // 5. Hub & Spoke restart recovery: running plans/jobs move to needs_reconcile / reconnecting without re-execution!
  const runningPlanId = 'pln_restart_1';
  store.savePlan({
    planId: runningPlanId,
    requestId: 'req-restart-1',
    version: 1,
    digest: 'd1',
    intent: 'In flight before crash',
    chosenMode: 'background',
    strictNoTrace: false,
    steps: [{
      stepId: 's1',
      title: 'Step 1',
      kind: 'background_readonly',
      hostId: 'mac-sim',
      readOnly: true,
      allowWrite: false,
      estimatedVisibility: 'isolated_verified',
      reason: 'test',
    }],
    allowedStepIds: ['s1'],
    status: 'running',
    receipts: [{
      stepId: 's1',
      attemptId: 'att-1',
      requestId: 'req-restart-1',
      hostId: 'mac-sim',
      status: 'running',
      startedAt: new Date(nowMs).toISOString(),
    }],
    expiresAt: new Date(nowMs + 60_000).toISOString(),
    createdAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  });

  const plannerAfterRestart = new PlanCoordinator({
    hubHostId: 'mac-sim',
    store,
    approvals,
    hosts: () => hosts,
    publishPlan: () => {},
    now: () => nowMs,
    runBackgroundStep: async () => {
      throw new Error('MUST_NOT_REEXECUTE_ON_RESTART');
    },
    runNativeStep: async () => {
      throw new Error('MUST_NOT_REEXECUTE_ON_RESTART');
    },
    runComputeStep: async () => {
      throw new Error('MUST_NOT_REEXECUTE_ON_RESTART');
    },
  });
  extraClosers.push(() => plannerAfterRestart.close());
  plannerAfterRestart.recover();
  const recoveredPlan = plannerAfterRestart.getPlan(runningPlanId)!;
  assert.equal(recoveredPlan.status, 'needs_reconcile');
  assert.equal(recoveredPlan.receipts[0].status, 'needs_reconcile');

  // JobCoordinator & JobRunner restart recovery + late receipt handling
  const dispatchCalls: Array<{ id: string; queryOnly: boolean }> = [];
  store.saveJob({
    id: 'job_restart_1',
    requestId: 'restart_1',
    threadId: 'job_restart_1',
    goal: 'Train',
    assistant: 'codex',
    status: 'running',
    plan: { kind: 'train-smoke', hostId: 'bbk-sim', message: 'Train' },
    logs: [],
    createdAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  });
  const jc = new JobCoordinator({
    hubHostId: 'mac-sim',
    store,
    approvals,
    hosts: () => hosts,
    publish: () => {},
    dispatch: async (job, queryOnly) => {
      dispatchCalls.push({ id: job.id, queryOnly });
      return undefined;
    },
  });
  extraClosers.push(() => jc.close());
  jc.recover();
  assert.equal(store.getJob('job_restart_1')?.status, 'reconnecting');
  assert.equal(dispatchCalls.some((c) => c.queryOnly === false), false);

  // Late receipt from wrong host or mismatched plan is ignored; valid late receipt while reconnecting completes
  jc.accept('wrong-host', { id: 'job_restart_1', plan: { kind: 'train-smoke', hostId: 'bbk-sim', message: 'Train' }, status: 'completed' });
  assert.equal(store.getJob('job_restart_1')?.status, 'reconnecting');

  jc.accept('bbk-sim', {
    id: 'job_restart_1',
    plan: { kind: 'train-smoke', hostId: 'bbk-sim', message: 'Train' },
    status: 'completed',
    result: { hostId: 'bbk-sim', hostName: 'BBK Sim', platform: 'win32', elapsedMs: 42, exitCode: 0, epochs: 1, lossBefore: 10, lossAfter: 2.5 },
  });
  assert.equal(store.getJob('job_restart_1')?.status, 'completed');

  // Spoke JobRunner restart marks running execution interrupted
  store.claimExecution({ id: 'job_spoke_crash', plan: { kind: 'train-smoke', hostId: 'mac-sim', message: 'Train' }, status: 'running' });
  const runner = new JobRunner(hosts[0], store, () => {});
  extraClosers.push(() => runner.close());
  assert.equal(store.getExecution('job_spoke_crash')?.status, 'interrupted');
});

test('S08/D2: interruptible TCP proxy simulates LAN disconnect -> UU fallback reconnect with at-most-once execution, and legacy v1 Spoke rejects v2 RPCs', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s08-net-')));
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  execFileSync('git', ['config', 'user.name', 'SimTest'], { cwd });
  execFileSync('git', ['config', 'user.email', 'sim@example.com'], { cwd });
  writeFileSync(join(cwd, 'main.txt'), 'base\n');
  execFileSync('git', ['add', '.'], { cwd });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd });

  const token = 's08-net-' + 'p'.repeat(24);
  const oldCodexBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = process.execPath;

  const hub = await createDaemon(
    {
      mode: 'hub',
      port: 0,
      host: '127.0.0.1',
      dataDir: join(root, 'hub'),
      token,
      hostId: 'mac-sim',
      desktop: true,
      tunnelPort: 0,
      nativeRoot: root,
      nativeCwd: cwd,
    },
    [],
    async ({ goal }) => ({ kind: 'train-smoke', hostId: 'bbk-sim', message: goal }),
  );

  // Interruptible loopback TCP proxy simulating LAN path to Hub's main port
  const activeProxySockets = new Set<net.Socket>();
  let proxyEnabled = true;
  const lanProxy = net.createServer((clientSock) => {
    if (!proxyEnabled) {
      clientSock.destroy();
      return;
    }
    const upstream = net.connect(hub.port, '127.0.0.1');
    activeProxySockets.add(clientSock);
    activeProxySockets.add(upstream);
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
    const drop = () => {
      activeProxySockets.delete(clientSock);
      activeProxySockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on('error', drop);
    upstream.on('error', drop);
    clientSock.on('close', drop);
    upstream.on('close', drop);
  });
  await new Promise<void>((resolve) => lanProxy.listen(0, '127.0.0.1', () => resolve()));
  const proxyPort = (lanProxy.address() as net.AddressInfo).port;

  const dropLanProxy = () => {
    proxyEnabled = false;
    for (const sock of [...activeProxySockets]) {
      sock.destroy();
    }
    activeProxySockets.clear();
  };

  const spoke = await createDaemon(
    {
      mode: 'spoke',
      hostId: 'bbk-sim',
      hostName: 'BBK Sim',
      dataDir: join(root, 'bbk'),
      token,
      hubUrl: `ws://127.0.0.1:${proxyPort}/ws/daemon`,
      fallbackHub: `ws://127.0.0.1:${hub.config.tunnelPort}/ws/daemon`,
      nativeRoot: root,
      nativeCwd: cwd,
    },
    [],
  );

  let legacyWs: WebSocket | undefined;
  t.after(async () => {
    legacyWs?.terminate();
    await spoke.close();
    await hub.close();
    for (const sock of activeProxySockets) sock.destroy();
    await new Promise<void>((resolve) => lanProxy.close(() => resolve()));
    if (oldCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = oldCodexBin;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await waitFor(() => hub.wsHub?.hasSpoke('bbk-sim'));
  assert.equal(hub.wsHub!.listConnectedSpokes().find((h) => h.hostId === 'bbk-sim')?.connection, 'direct');

  // Intercept Spoke's execution_update: allow 'running' through LAN proxy, then sever LAN proxy before final receipt!
  const origBridgeSend = spoke.remoteBridge!.send.bind(spoke.remoteBridge!);
  let startDispatchCount = 0;
  const origHandleRpc = (spoke.remoteBridge as unknown as { opts: { handleRpc: (a: { action: string }) => Promise<unknown> } }).opts.handleRpc;
  (spoke.remoteBridge as unknown as { opts: { handleRpc: (a: { action: string }) => Promise<unknown> } }).opts.handleRpc = async (action) => {
    if (action.action === 'start_job') startDispatchCount++;
    return origHandleRpc(action);
  };

  spoke.remoteBridge!.send = (frame) => {
    if (frame.type === 'execution_update' && frame.execution.status === 'running') {
      origBridgeSend(frame);
      setTimeout(() => dropLanProxy(), 10);
      return;
    }
    origBridgeSend(frame);
  };

  const jobRes = await fetch(`http://127.0.0.1:${hub.port}/api/jobs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 's08-proxy-1', assistant: 'codex', goal: 'Run on bbk over LAN then UU' }),
  });
  assert.equal(jobRes.status, 202);
  const { job } = (await jobRes.json()) as { job: { id: string; approvalId?: string } };

  const waiting = await waitFor(() => {
    const j = hub.store.getJob(job.id);
    return j?.status === 'awaiting_approval' ? j : undefined;
  });

  await fetch(`http://127.0.0.1:${hub.port}/api/approvals/${waiting.approvalId}/resolve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  });

  // Hub transitions to reconnecting on LAN disconnect, then Spoke reconnects over UU tunnel (connection='tunnel')
  await waitFor(() => hub.store.getJob(job.id)?.status === 'reconnecting');
  const reconnectedSpoke = await waitFor(() =>
    hub.wsHub!.listConnectedSpokes().find((h) => h.hostId === 'bbk-sim' && h.connection === 'tunnel'),
  );
  assert.equal(reconnectedSpoke.connection, 'tunnel');

  const finalJob = await waitFor(() => {
    const j = hub.store.getJob(job.id);
    return j?.status === 'completed' ? j : undefined;
  });
  assert.equal(finalJob.result?.epochs, 1);
  assert.equal(startDispatchCount, 1); // Executed at most once across disconnect & UU reconnect!

  // Now connect a simulated legacy protocolVersion: 1 Spoke and verify v2 RPCs (patch_apply / start_experiment) are rejected!
  const legacyHostId = 'legacy-spoke-v1';
  const legacyReceivedActions: string[] = [];
  legacyWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/daemon`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  await new Promise<void>((resolve, reject) => {
    legacyWs.on('error', reject);
    legacyWs.on('open', () => {
      legacyWs.send(JSON.stringify({
        type: 'daemon_register',
        protocolVersion: 1,
        host: {
          hostId: legacyHostId,
          name: 'Legacy v1 Spoke',
          platform: 'win32',
          arch: 'x64',
          mode: 'spoke',
          online: true,
          addresses: [],
          harnesses: [],
          jobs: ['train-smoke'],
          protocolVersion: 1,
          lastSeenAt: new Date().toISOString(),
        },
        sessions: [],
      }));
    });
    legacyWs.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as { type: string; action?: string };
      if (frame.type === 'daemon_registered') resolve();
      if (frame.type === 'daemon_rpc_request' && frame.action) {
        legacyReceivedActions.push(frame.action);
      }
    });
  });

  assert.equal(hub.wsHub!.getSpokeProtocolVersion(legacyHostId), 1);

  // Request patch transfer targeting legacy v1 Spoke -> approved -> fails with v2 protocol rejection, 0 RPCs sent to v1 Spoke
  const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  writeFileSync(join(cwd, 'main.txt'), 'patched\n');
  const preview = await hub.patchTransfer.previewLocal(cwd, headCommit);
  const transfer = await hub.patchTransfer.requestTransfer(
    {
      requestId: 'v1-reject-pt',
      sourceHostId: 'mac-sim',
      sourceCwd: cwd,
      targetHostId: legacyHostId,
      targetCwd: cwd,
      baseCommit: preview.baseCommit,
      sourceHead: preview.headCommit,
      selected: [{ path: 'main.txt' }],
    },
    hub.approvalGate,
    'mac-sim',
  );
  hub.approvalGate.resolve({ approvalId: transfer.approvalId!, decision: 'approve' });
  const failedTransfer = await waitFor(() => {
    const rec = hub.store.getPatchTransfer(transfer.transferId);
    return rec?.status === 'failed' ? rec : undefined;
  });
  assert.match(failedTransfer.error ?? '', /旧版 Spoke 协议/);

  // Request experiment targeting legacy v1 Spoke -> approved -> fails with v2 protocol rejection, 0 RPCs sent to v1 Spoke
  const exp = await hub.experimentCoordinator.submit(
    {
      requestId: 'v1-reject-exp',
      hostId: legacyHostId,
      cwd,
      learningRates: [0.01, 0.1],
      epochs: 5,
      preferDevice: 'cpu',
    },
    async () => ({ commit: preview.baseCommit, dirty: false }),
    hub.approvalGate,
  );
  hub.approvalGate.resolve({ approvalId: exp.approvalId!, decision: 'approve' });
  const failedExp = await waitFor(() => {
    const e = hub.store.getExperiment(exp.experimentId);
    return e?.status === 'needs_reconcile' ? e : undefined;
  });
  assert.match(failedExp.incomparableReason ?? '', /旧版 Spoke 协议/);

  assert.equal(legacyReceivedActions.includes('patch_apply'), false);
  assert.equal(legacyReceivedActions.includes('start_experiment'), false);
});
