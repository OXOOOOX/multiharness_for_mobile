import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ExecutionPlan, HostInfo, SourceCapabilityProfile } from '@multiharness/protocol';
import { ApprovalGate } from '../../src/runtime/approvalGate.js';
import { CapabilityRegistry, capabilityScopeKey } from '../../src/runtime/capabilities.js';
import { PlanCoordinator, VISIBILITY_NOTICE_TEXT } from '../../src/runtime/planCoordinator.js';
import { SqliteStore } from '../../src/store/sqliteStore.js';

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeHost(cwd: string): HostInfo[] {
  return [
    {
      hostId: 'mac-sim',
      name: 'Mac Sim',
      platform: 'darwin',
      arch: 'arm64',
      mode: 'hub',
      online: true,
      addresses: ['127.0.0.1'],
      nativeCwd: cwd,
      harnesses: [
        {
          kind: 'codex',
          displayName: 'Codex',
          available: true,
          acp: true,
          assistantModels: [
            { id: 'gpt-5', displayName: 'GPT-5', isDefault: true, thinking: ['low', 'medium', 'high'] },
            { id: 'gpt-5-mini', displayName: 'GPT-5 Mini', isDefault: false, thinking: ['low', 'medium'] },
          ],
        },
      ],
      lastSeenAt: new Date().toISOString(),
    },
  ];
}

function makeCap(
  accountScope: string,
  configHash: string,
  isolation: SourceCapabilityProfile['backgroundHistoryIsolation'],
): SourceCapabilityProfile {
  return {
    scopeKey: capabilityScopeKey('mac-sim', accountScope, 'codex_cli'),
    hostId: 'mac-sim',
    accountScope,
    sourceKind: 'codex_cli',
    harness: 'codex',
    version: '1.0.0',
    configHash,
    canDiscover: true,
    canReadReplay: true,
    canFollowReadonly: true,
    canContinueSameThread: true,
    canReleaseHandoff: true,
    nativeVisibility: 'verified_visible',
    canLocateExact: true,
    backgroundHistoryIsolation: isolation,
    observationMode: 'live_events',
    granularity: 'full_turn',
    availability: 'ready',
    verifiedAt: new Date().toISOString(),
    isSimulated: true,
  };
}

test('S15: single approval for 2 parallel read-only subtasks, visibility notice ack/re-prompt rules, plan mutation invalidation, and strictNoTrace gate', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sim-s15-'));
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir, { recursive: true });

  const store = new SqliteStore(path.join(root, 'data'));
  const approvals = new ApprovalGate(store);
  const capRegistry = new CapabilityRegistry(store);
  const executedSteps: Array<{ planId: string; stepId: string; model?: string }> = [];
  let inFlightCount = 0;
  let maxConcurrentSeen = 0;

  capRegistry.record(makeCap('acct-1', 'cfg-v1', 'may_leave_trace'));

  const coordinator = new PlanCoordinator({
    hubHostId: 'mac-sim',
    store,
    approvals,
    hosts: () => makeHost(workDir),
    publishPlan: (_plan: ExecutionPlan) => {},
    checkCapability: (hostId, sourceKind, accountScope) =>
      capRegistry.get({ hostId, sourceKind, accountScope }),
    runBackgroundStep: async ({ plan, step }) => {
      inFlightCount += 1;
      maxConcurrentSeen = Math.max(maxConcurrentSeen, inFlightCount);
      executedSteps.push({ planId: plan.planId, stepId: step.stepId, model: step.model });
      await new Promise(r => setTimeout(r, 40));
      inFlightCount -= 1;
      return { status: 'completed', output: `done:${step.stepId}` };
    },
    runNativeStep: async () => ({ status: 'completed', output: 'native-ok' }),
    runComputeStep: async () => ({ status: 'completed', output: 'compute-ok' }),
  });

  t.after(async () => {
    await coordinator.close();
    approvals.cancelAllPending();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. First-time use of may_leave_trace background source shows visibility notice;
  //    ONE approval launches BOTH parallel read-only subtasks (2 receipts, 1 approval)
  const plan1 = coordinator.submitPlan({
    requestId: 'req-s15-first',
    goal: 'Parallel read-only analysis',
    assistant: 'codex',
    model: 'gpt-5',
    mode: 'background',
    accountScope: 'acct-1',
    maxParallelSubtasks: 2,
    subtasks: [
      {
        stepId: 'ana_1',
        title: 'Analyze module 1',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
        inputSlice: 'Inspect part 1',
      },
      {
        stepId: 'ana_2',
        title: 'Analyze module 2',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
        inputSlice: 'Inspect part 2',
      },
    ],
  });

  assert.equal(plan1.visibilityNotice, VISIBILITY_NOTICE_TEXT);
  assert.ok(plan1.approvalId);
  const apr1 = store.getApproval(plan1.approvalId!)!;
  assert.equal(apr1.scopeKind, 'readonly_plan');
  assert.equal(apr1.visibilityNotice, VISIBILITY_NOTICE_TEXT);
  // Zero execution before approval
  assert.equal(executedSteps.length, 0);

  approvals.resolve({ approvalId: plan1.approvalId!, decision: 'approve' });
  await waitFor(() => coordinator.getPlan(plan1.planId)?.status === 'completed');

  const done1 = coordinator.getPlan(plan1.planId)!;
  assert.equal(done1.receipts.length, 2);
  assert.ok(done1.receipts.every(r => r.status === 'completed'));
  assert.equal(maxConcurrentSeen, 2);
  // Only 1 approval was created for both subtasks
  assert.equal(store.listApprovals().filter(a => a.sessionId === plan1.planId).length, 1);

  // 2. Repeating same (hostId, accountScope, sourceKind, configHash) does NOT re-prompt
  const plan2 = coordinator.submitPlan({
    requestId: 'req-s15-repeat',
    goal: 'Second read-only analysis same config',
    assistant: 'codex',
    model: 'gpt-5',
    mode: 'background',
    accountScope: 'acct-1',
    subtasks: [
      {
        stepId: 'ana_repeat',
        title: 'Repeat analyze',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
      },
    ],
  });
  assert.equal(plan2.visibilityNotice, undefined);
  assert.equal(store.getApproval(plan2.approvalId!)?.visibilityNotice, undefined);
  approvals.resolve({ approvalId: plan2.approvalId!, decision: 'approve' });
  await waitFor(() => coordinator.getPlan(plan2.planId)?.status === 'completed');

  // 3. Switching accountScope DOES re-prompt
  capRegistry.record(makeCap('acct-2', 'cfg-v1', 'may_leave_trace'));
  const planSwitchAccount = coordinator.submitPlan({
    requestId: 'req-s15-acct2',
    goal: 'Switched account',
    assistant: 'codex',
    model: 'gpt-5',
    mode: 'background',
    accountScope: 'acct-2',
    subtasks: [
      {
        stepId: 'ana_acct2',
        title: 'Analyze acct-2',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
      },
    ],
  });
  assert.equal(planSwitchAccount.visibilityNotice, VISIBILITY_NOTICE_TEXT);
  coordinator.cancelPlan(planSwitchAccount.planId);

  // 4. Changing configHash (model/config change) DOES re-prompt
  capRegistry.record(makeCap('acct-1', 'cfg-v2', 'may_leave_trace'));
  const planNewConfig = coordinator.submitPlan({
    requestId: 'req-s15-cfg2',
    goal: 'Changed configHash',
    assistant: 'codex',
    model: 'gpt-5',
    mode: 'background',
    accountScope: 'acct-1',
    subtasks: [
      {
        stepId: 'ana_cfg2',
        title: 'Analyze cfg-v2',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
      },
    ],
  });
  assert.equal(planNewConfig.visibilityNotice, VISIBILITY_NOTICE_TEXT);
  coordinator.cancelPlan(planNewConfig.planId);

  // 5. Mutating plan (switching model or adding new material) invalidates old approval & blocks without new approval
  const planMutate = coordinator.submitPlan({
    requestId: 'req-s15-mutate',
    goal: 'Initial plan before mutation',
    assistant: 'codex',
    model: 'gpt-5',
    mode: 'background',
    accountScope: 'acct-1',
    subtasks: [
      {
        stepId: 'step_orig',
        title: 'Original step',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
      },
    ],
  });
  const oldApprovalId = planMutate.approvalId!;
  const execCountBeforeMutate = executedSteps.length;

  const mutated = coordinator.modifyPlan(planMutate.planId, {
    model: 'gpt-5-mini',
    subtasks: [
      {
        stepId: 'step_orig',
        title: 'Original step',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        model: 'gpt-5-mini',
        readOnly: true,
      },
      {
        stepId: 'step_extra',
        title: 'Added extra material',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        model: 'gpt-5-mini',
        readOnly: true,
        inputSlice: 'new material',
      },
    ],
  });
  assert.equal(mutated.version, 2);
  assert.notEqual(mutated.digest, planMutate.digest);
  assert.notEqual(mutated.approvalId, oldApprovalId);
  assert.equal(store.getApproval(oldApprovalId)?.state, 'expired');
  assert.equal(executedSteps.length, execCountBeforeMutate);

  // Trying to approve expired v1 approval must not execute anything
  assert.equal(approvals.resolve({ approvalId: oldApprovalId, decision: 'approve' }).state, 'expired');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(executedSteps.length, execCountBeforeMutate);

  // Denying/withdrawing v2 approval prevents execution
  approvals.resolve({ approvalId: mutated.approvalId!, decision: 'deny' });
  await waitFor(() => coordinator.getPlan(mutated.planId)?.status === 'denied');
  assert.equal(executedSteps.length, execCountBeforeMutate);

  // 6. Attempting write file inside read-only plan is blocked immediately
  assert.throws(() => {
    coordinator.submitPlan({
      requestId: 'req-s15-write-attempt',
      goal: 'Attempt write in background mode',
      assistant: 'codex',
      mode: 'background',
      subtasks: [
        {
          stepId: 'bad_write',
          title: 'Write attempt',
          kind: 'background_readonly',
          hostId: 'mac-sim',
          readOnly: false,
        },
      ],
    });
  }, /阻断/);

  assert.throws(() => {
    coordinator.submitPlan({
      requestId: 'req-s15-writeback-inline',
      goal: 'Attempt writeback inline',
      assistant: 'codex',
      subtasks: [
        {
          stepId: 'bad_wb',
          title: 'Inline writeback',
          kind: 'writeback',
          hostId: 'mac-sim',
          cwd: workDir,
          readOnly: false,
        },
      ],
    });
  }, /独立的审批流程/);

  // 7. strictNoTrace: true without isolated_verified blocks execution;
  //    with isolated_verified succeeds without visibility prompt
  assert.throws(() => {
    coordinator.submitPlan({
      requestId: 'req-s15-strict-blocked',
      goal: 'Strict no trace without isolation evidence',
      assistant: 'codex',
      mode: 'background',
      strictNoTrace: true,
      accountScope: 'acct-1',
    });
  }, /严格无痕模式.*阻断/);

  capRegistry.record(makeCap('acct-isolated', 'cfg-iso', 'isolated_verified'));
  const strictOkPlan = coordinator.submitPlan({
    requestId: 'req-s15-strict-ok',
    goal: 'Strict no trace with isolated_verified',
    assistant: 'codex',
    mode: 'background',
    strictNoTrace: true,
    accountScope: 'acct-isolated',
  });
  assert.equal(strictOkPlan.visibilityNotice, undefined);
  approvals.resolve({ approvalId: strictOkPlan.approvalId!, decision: 'approve' });
  await waitFor(() => coordinator.getPlan(strictOkPlan.planId)?.status === 'completed');
});
