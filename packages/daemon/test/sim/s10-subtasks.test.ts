import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MAX_ARTIFACTS_PER_MESSAGE, MAX_ARTIFACT_BYTES, type ExecutionPlan, type HostInfo } from '@multiharness/protocol';
import { ApprovalGate } from '../../src/runtime/approvalGate.js';
import { PlanCoordinator } from '../../src/runtime/planCoordinator.js';
import { SqliteStore } from '../../src/store/sqliteStore.js';

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeTestHosts(cwd: string): HostInfo[] {
  return [
    {
      hostId: 'mac-sim',
      name: 'Mac Sim',
      platform: process.platform,
      arch: process.arch,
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
        },
      ],
      jobs: ['train-smoke', 'dual-lr-mlp'],
      lastSeenAt: new Date().toISOString(),
    },
  ];
}

test('S10: PlanCoordinator subtasks isolation, partial failure, tool blocking, DAG guards, limits, and separate writeback approval', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sim-s10-'));
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir, { recursive: true });

  const store = new SqliteStore(path.join(root, 'data'));
  const approvals = new ApprovalGate(store);
  const publishedPlans: ExecutionPlan[] = [];
  const nativeCalls: Array<{ stepId: string; kind: string; inputSlice?: string }> = [];
  const bgCalls: Array<{ stepId: string; readOnly: boolean; allowWrite: boolean }> = [];

  let bg2Behavior: 'request_tool' | 'fail' | 'succeed' = 'request_tool';
  let slowGate: (() => void) | null = null;

  const coordinator = new PlanCoordinator({
    hubHostId: 'mac-sim',
    store,
    approvals,
    hosts: () => makeTestHosts(workDir),
    publishPlan: plan => {
      publishedPlans.push(plan);
    },
    runBackgroundStep: async ({ step, signal }) => {
      bgCalls.push({ stepId: step.stepId, readOnly: step.readOnly, allowWrite: step.allowWrite });
      if (step.stepId === 'bg_slow') {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) return reject(new Error('aborted'));
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          slowGate = resolve;
        });
        return { status: 'completed', output: 'slow-done' };
      }
      if (step.stepId === 'bg_2') {
        if (bg2Behavior === 'request_tool') {
          return {
            output: 'partial analysis before tool request',
            requestedTool: 'apply_patch',
          };
        }
        if (bg2Behavior === 'fail') {
          return { status: 'failed', output: 'partial-failure-log', error: 'simulated failure' };
        }
      }
      return { status: 'completed', output: `ok:${step.stepId}` };
    },
    runNativeStep: async ({ step }) => {
      nativeCalls.push({ stepId: step.stepId, kind: step.kind, inputSlice: step.inputSlice });
      return {
        status: 'completed',
        output: `native-done:${step.stepId}`,
        sessionId: 'ses-native-main',
        externalSessionId: 'ext-native-main',
      };
    },
    runComputeStep: async ({ step }) => ({ status: 'completed', output: step.title }),
  });

  t.after(async () => {
    await coordinator.close();
    approvals.cancelAllPending();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. 1 native main step + 2 background read-only subtasks, with bg_2 requesting a tool
  const plan1 = coordinator.submitPlan({
    requestId: 'req-s10-mixed-1',
    goal: 'Inspect repo and write summary',
    assistant: 'codex',
    targetHostId: 'mac-sim',
    targetCwd: workDir,
    subtasks: [
      {
        stepId: 'native_main',
        title: 'Main Native Thread',
        kind: 'native_create',
        hostId: 'mac-sim',
        cwd: workDir,
        readOnly: false,
        inputSlice: 'Coordinate analysis',
      },
      {
        stepId: 'bg_1',
        title: 'Read-only Subtask 1',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
        inputSlice: 'Check module A',
      },
      {
        stepId: 'bg_2',
        title: 'Read-only Subtask 2',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
        inputSlice: 'Check module B',
      },
    ],
  });

  assert.equal(plan1.chosenMode, 'mixed');
  assert.ok(plan1.approvalId);
  // Background subtasks have readOnly=true & allowWrite=false (never inherit native write rights)
  const bgStep1 = plan1.steps.find(s => s.stepId === 'bg_1')!;
  const bgStep2 = plan1.steps.find(s => s.stepId === 'bg_2')!;
  assert.equal(bgStep1.readOnly, true);
  assert.equal(bgStep1.allowWrite, false);
  assert.equal(bgStep2.readOnly, true);
  assert.equal(bgStep2.allowWrite, false);

  approvals.resolve({ approvalId: plan1.approvalId!, decision: 'approve' });
  await waitFor(() => coordinator.getPlan(plan1.planId)?.status === 'partial_failed');

  const donePlan1 = coordinator.getPlan(plan1.planId)!;
  assert.equal(donePlan1.status, 'partial_failed');
  // Main sessions table must NOT be polluted by background subtasks
  assert.equal(store.listSessions().length, 0);
  // Background subtasks executed with readOnly=true, allowWrite=false
  assert.ok(bgCalls.every(c => c.readOnly === true && c.allowWrite === false));

  const r1 = donePlan1.receipts.find(r => r.stepId === 'bg_1')!;
  const r2 = donePlan1.receipts.find(r => r.stepId === 'bg_2')!;
  assert.equal(r1.status, 'completed');
  assert.equal(r1.output, 'ok:bg_1');
  assert.equal(r2.status, 'blocked');
  assert.equal(r2.requestedTool, 'apply_patch');
  assert.equal(r2.output, 'partial analysis before tool request');

  const proposals = coordinator.getFollowUpProposals(plan1.planId);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].stepId, 'bg_2');
  assert.equal(proposals[0].requestedTool, 'apply_patch');
  assert.equal(proposals[0].suggestedInput.mode, 'native');

  // 2. Partial failure with downstream dependency cancellation
  bg2Behavior = 'fail';
  const plan2 = coordinator.submitPlan({
    requestId: 'req-s10-partial-fail',
    goal: 'Partial fail + dependent cancellation',
    assistant: 'codex',
    subtasks: [
      {
        stepId: 'bg_1',
        title: 'BG 1',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
      },
      {
        stepId: 'bg_2',
        title: 'BG 2 fail',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
      },
      {
        stepId: 'bg_downstream',
        title: 'BG downstream',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
        dependsOn: ['bg_2'],
      },
    ],
  });
  approvals.resolve({ approvalId: plan2.approvalId!, decision: 'approve' });
  await waitFor(() => coordinator.getPlan(plan2.planId)?.status === 'partial_failed');
  const donePlan2 = coordinator.getPlan(plan2.planId)!;
  assert.equal(donePlan2.receipts.find(r => r.stepId === 'bg_1')?.status, 'completed');
  assert.equal(donePlan2.receipts.find(r => r.stepId === 'bg_2')?.status, 'failed');
  assert.equal(donePlan2.receipts.find(r => r.stepId === 'bg_downstream')?.status, 'cancelled');

  // 3. Cancel stops unstarted steps
  bg2Behavior = 'succeed';
  const planCancel = coordinator.submitPlan({
    requestId: 'req-s10-cancel',
    goal: 'Cancel unstarted',
    assistant: 'codex',
    subtasks: [
      {
        stepId: 'bg_slow',
        title: 'Slow step',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
      },
      {
        stepId: 'bg_unstarted',
        title: 'Never starts',
        kind: 'background_readonly',
        hostId: 'mac-sim',
        readOnly: true,
        dependsOn: ['bg_slow'],
      },
    ],
  });
  approvals.resolve({ approvalId: planCancel.approvalId!, decision: 'approve' });
  await waitFor(() => slowGate !== null);
  const cancelledPlan = coordinator.cancelPlan(planCancel.planId);
  assert.equal(cancelledPlan.status, 'cancelled');
  await waitFor(() => {
    const p = coordinator.getPlan(planCancel.planId);
    return Boolean(p && !p.receipts.some(r => r.stepId === 'bg_unstarted' && r.status === 'completed'));
  });
  assert.equal(bgCalls.some(c => c.stepId === 'bg_unstarted'), false);

  // 4. Circular dependsOn rejected
  assert.throws(() => {
    coordinator.submitPlan({
      requestId: 'req-s10-cycle',
      goal: 'Cycle test',
      assistant: 'codex',
      subtasks: [
        {
          stepId: 'step_a',
          title: 'A',
          kind: 'background_readonly',
          hostId: 'mac-sim',
          readOnly: true,
          dependsOn: ['step_b'],
        },
        {
          stepId: 'step_b',
          title: 'B',
          kind: 'background_readonly',
          hostId: 'mac-sim',
          readOnly: true,
          dependsOn: ['step_a'],
        },
      ],
    });
  }, /循环依赖/);

  // 5. 6 attachments rejected (MAX_ARTIFACTS_PER_MESSAGE = 5)
  assert.equal(MAX_ARTIFACTS_PER_MESSAGE, 5);
  assert.throws(() => {
    coordinator.submitPlan({
      requestId: 'req-s10-6att',
      goal: 'Too many attachments',
      assistant: 'codex',
      subtasks: [
        {
          stepId: 'bg_att',
          title: 'Too many',
          kind: 'background_readonly',
          hostId: 'mac-sim',
          readOnly: true,
          attachments: Array.from({ length: 6 }, (_, i) => ({
            name: `file-${i}.txt`,
            kind: 'log_excerpt',
            mimeType: 'text/plain',
            content: `sample-${i}`,
          })),
        },
      ],
    });
  }, /上限/);

  // 6. >1 MiB attachment rejected
  assert.throws(() => {
    coordinator.submitPlan({
      requestId: 'req-s10-oversized',
      goal: 'Oversized attachment',
      assistant: 'codex',
      subtasks: [
        {
          stepId: 'bg_big',
          title: 'Oversized',
          kind: 'background_readonly',
          hostId: 'mac-sim',
          readOnly: true,
          attachments: [
            {
              name: 'huge.txt',
              kind: 'log_excerpt',
              mimeType: 'text/plain',
              content: 'x'.repeat(MAX_ARTIFACT_BYTES + 1),
            },
          ],
        },
      ],
    });
  }, /超出上限/);

  // 7. prepareWriteback requires a separate approval
  const nativeCallsBeforeWb = nativeCalls.length;
  const wbApprovalDeny = coordinator.prepareWriteback({
    requestId: 'req-s10-wb-deny',
    planId: plan1.planId,
    targetHostId: 'mac-sim',
    targetHarness: 'codex',
    targetCwd: workDir,
    editedContent: 'Edited findings to write back (denied)',
    selectedStepIds: ['bg_1'],
  });
  assert.equal(wbApprovalDeny.scopeKind, 'writeback');
  assert.equal(wbApprovalDeny.risk, 'high');
  assert.equal(wbApprovalDeny.state, 'pending');
  assert.equal(nativeCalls.length, nativeCallsBeforeWb);

  approvals.resolve({ approvalId: wbApprovalDeny.id, decision: 'deny' });
  const deniedWbState = await coordinator.waitForWriteback(wbApprovalDeny.id);
  assert.equal(deniedWbState?.status, 'denied');
  assert.equal(nativeCalls.length, nativeCallsBeforeWb);

  const wbApprovalOk = coordinator.prepareWriteback({
    requestId: 'req-s10-wb-approve',
    planId: plan1.planId,
    targetHostId: 'mac-sim',
    targetHarness: 'codex',
    targetCwd: workDir,
    editedContent: 'Edited findings to write back (approved)',
    selectedStepIds: ['bg_1'],
  });
  assert.equal(nativeCalls.length, nativeCallsBeforeWb);

  approvals.resolve({ approvalId: wbApprovalOk.id, decision: 'approve' });
  const okWbState = await coordinator.waitForWriteback(wbApprovalOk.id);
  assert.equal(okWbState?.status, 'completed');
  assert.equal(nativeCalls.length, nativeCallsBeforeWb + 1);
  assert.equal(nativeCalls.at(-1)?.kind, 'writeback');
});
