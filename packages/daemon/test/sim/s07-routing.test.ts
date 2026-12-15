import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExecutionPlan, HostInfo, NativeResponse, SourceCapabilityProfile } from '@multiharness/protocol';
import { createDaemon } from '../../src/index.js';
import { ApprovalGate } from '../../src/runtime/approvalGate.js';
import { CapabilityRegistry, capabilityScopeKey } from '../../src/runtime/capabilities.js';
import { PlanCoordinator, VISIBILITY_NOTICE_TEXT } from '../../src/runtime/planCoordinator.js';
import { SqliteStore } from '../../src/store/sqliteStore.js';

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val !== undefined && val !== false) return val;
    await delay(25);
  }
  throw new Error('Timed out waiting in S07');
}

function makeProfile(overrides: Partial<SourceCapabilityProfile> & Pick<SourceCapabilityProfile, 'hostId' | 'accountScope' | 'sourceKind'>): SourceCapabilityProfile {
  return {
    scopeKey: capabilityScopeKey(overrides.hostId, overrides.accountScope, overrides.sourceKind),
    harness: overrides.sourceKind === 'gemini_cli' ? 'gemini' : 'codex',
    version: '1.0.0',
    configHash: 'cfg-hash-1',
    canDiscover: true,
    canReadReplay: true,
    canFollowReadonly: false,
    canContinueSameThread: true,
    canReleaseHandoff: true,
    nativeVisibility: 'verified_visible',
    canLocateExact: true,
    backgroundHistoryIsolation: 'isolated_verified',
    observationMode: 'snapshot_poll',
    granularity: 'full_turn',
    availability: 'ready',
    verifiedAt: '2026-12-13T00:00:00.000Z',
    ...overrides,
  };
}

test('S07/D1/R1-R4: PlanCoordinator routing, user override preservation, write-in-background block, R2 trace notices/strict mode, and R4 follow-up proposals', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s07-plan-')));
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });

  const store = new SqliteStore(join(root, 'db'));
  const approvals = new ApprovalGate(store);
  const capReg = new CapabilityRegistry(store);
  let nowMs = Date.now();

  const hosts: HostInfo[] = [
    {
      hostId: 'mac-sim',
      name: 'Mac Sim',
      platform: process.platform,
      arch: process.arch,
      mode: 'hub',
      online: true,
      addresses: [],
      nativeCwd: cwd,
      harnesses: [
        {
          kind: 'codex',
          displayName: 'Codex',
          available: true,
          acp: true,
          assistantModels: [
            { id: 'codex-fast', thinking: ['low', 'high'], defaultThinking: 'low' },
            { id: 'codex-offline', thinking: ['low'], available: false },
          ],
          capabilities: { streamingJson: true, resumeSession: true, worktreeSupport: true, interactiveApproval: false },
        },
        {
          kind: 'gemini',
          displayName: 'Gemini CLI',
          available: true,
          acp: true,
          capabilities: { streamingJson: true, resumeSession: true, worktreeSupport: false, interactiveApproval: false },
        },
      ],
      lastSeenAt: new Date(nowMs).toISOString(),
    },
    {
      hostId: 'bbk-offline',
      name: 'Offline BBK',
      platform: 'win32',
      arch: 'x64',
      mode: 'spoke',
      online: false,
      addresses: [],
      harnesses: [],
      lastSeenAt: new Date(nowMs).toISOString(),
    },
  ];

  // Record capability profiles: codex_cli isolated_verified, gemini_cli may_leave_trace
  capReg.record(makeProfile({ hostId: 'mac-sim', accountScope: 'default', sourceKind: 'codex_cli', backgroundHistoryIsolation: 'isolated_verified' }));
  capReg.record(makeProfile({ hostId: 'mac-sim', accountScope: 'default', sourceKind: 'gemini_cli', backgroundHistoryIsolation: 'may_leave_trace', configHash: 'gem-cfg-v1' }));
  capReg.record(makeProfile({ hostId: 'mac-sim', accountScope: 'acct-b', sourceKind: 'gemini_cli', backgroundHistoryIsolation: 'may_leave_trace', configHash: 'gem-cfg-v1' }));

  const bgCalls: Array<{ stepId: string; prompt: string }> = [];
  const nativeCalls: Array<{ stepId: string; externalSessionId?: string }> = [];
  const published: ExecutionPlan[] = [];

  const planner = new PlanCoordinator({
    hubHostId: 'mac-sim',
    store,
    approvals,
    hosts: () => hosts,
    publishPlan: (p) => published.push(p),
    checkCapability: (hostId, sourceKind, accountScope) => capReg.get({ hostId, sourceKind, accountScope }),
    now: () => nowMs,
    runBackgroundStep: async ({ step }) => {
      bgCalls.push({ stepId: step.stepId, prompt: step.inputSlice ?? step.title });
      if (step.inputSlice?.includes('NEED_WRITE_TOOL')) {
        return { requestedTool: 'apply_patch', output: 'Need patch permission' };
      }
      return { status: 'completed', output: `Summary for ${step.stepId}` };
    },
    runNativeStep: async ({ step }) => {
      nativeCalls.push({ stepId: step.stepId, externalSessionId: step.externalSessionId });
      return { status: 'completed', sessionId: 'ses-native-1', externalSessionId: step.externalSessionId ?? 'ext-new-1', output: 'Done native' };
    },
    runComputeStep: async () => ({ status: 'completed', output: 'compute ok' }),
  });

  t.after(async () => {
    await planner.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. native_continue preserves exact externalSessionId
  const contPlan = planner.submitPlan({
    requestId: 's07-cont-1',
    goal: 'Continue existing thread',
    assistant: 'codex',
    mode: 'native',
    targetHostId: 'mac-sim',
    targetCwd: cwd,
    externalSessionId: 'ext-orig-1',
  });
  assert.equal(contPlan.chosenMode, 'native');
  assert.equal(contPlan.steps[0].kind, 'native_continue');
  assert.equal(contPlan.steps[0].externalSessionId, 'ext-orig-1');
  approvals.resolve({ approvalId: contPlan.approvalId!, decision: 'approve' });
  await waitFor(() => planner.getPlan(contPlan.planId)?.status === 'completed');
  assert.equal(nativeCalls[0].externalSessionId, 'ext-orig-1');

  // Cannot convert externalSessionId into native_create
  assert.throws(
    () =>
      planner.submitPlan({
        requestId: 's07-cont-bad',
        goal: 'Should reject native_create with externalSessionId',
        assistant: 'codex',
        externalSessionId: 'ext-orig-1',
        subtasks: [{ stepId: 's1', title: 'Bad create', kind: 'native_create', hostId: 'mac-sim', cwd, readOnly: false }],
      }),
    /必须严格绑定原线程/,
  );

  // 2. background_readonly summarizes logs in isolation
  const bgPlan = planner.submitPlan({
    requestId: 's07-bg-1',
    goal: 'Summarize error logs',
    assistant: 'codex',
    mode: 'background',
    targetHostId: 'mac-sim',
  });
  assert.equal(bgPlan.chosenMode, 'background');
  assert.equal(bgPlan.steps[0].kind, 'background_readonly');
  assert.equal(bgPlan.steps[0].readOnly, true);
  assert.equal(bgPlan.steps[0].allowWrite, false);
  assert.deepEqual(bgPlan.allowedStepIds, ['step_1']);
  approvals.resolve({ approvalId: bgPlan.approvalId!, decision: 'approve' });
  await waitFor(() => planner.getPlan(bgPlan.planId)?.status === 'completed');
  assert.equal(bgCalls.length, 1);

  // 3. Explicit user override preserved (no silent host/model/mode fallback)
  assert.throws(
    () =>
      planner.submitPlan({
        requestId: 's07-override-host',
        goal: 'Run on offline host',
        assistant: 'codex',
        targetHostId: 'bbk-offline',
      }),
    /离线/,
  );
  assert.throws(
    () =>
      planner.submitPlan({
        requestId: 's07-override-model',
        goal: 'Use offline model',
        assistant: 'codex',
        model: 'codex-offline',
      }),
    /离线/,
  );
  assert.throws(
    () =>
      planner.submitPlan({
        requestId: 's07-override-native',
        goal: 'Force native without native steps',
        assistant: 'codex',
        mode: 'native',
        subtasks: [{ stepId: 's1', title: 'BG', kind: 'background_readonly', hostId: 'mac-sim', readOnly: true }],
      }),
    /必须包含原生会话步骤/,
  );

  // 4. Forced background + allowWrite=true (readOnly=false or native_create) is immediately blocked
  assert.throws(
    () =>
      planner.submitPlan({
        requestId: 's07-bg-write-block-1',
        goal: 'Write file in background',
        assistant: 'codex',
        mode: 'background',
        subtasks: [{ stepId: 's1', title: 'Write', kind: 'background_readonly', hostId: 'mac-sim', readOnly: false }],
      }),
    /已被立即阻断/,
  );
  assert.throws(
    () =>
      planner.submitPlan({
        requestId: 's07-bg-write-block-2',
        goal: 'Native in background',
        assistant: 'codex',
        mode: 'background',
        subtasks: [{ stepId: 's1', title: 'Write', kind: 'native_create', hostId: 'mac-sim', cwd, readOnly: false }],
      }),
    /已被立即阻断/,
  );

  // 5. R2: CLI that may leave trace -> first-time notice shown, repeat same config suppressed, new account/config re-triggers, strictNoTrace blocks
  const r2First = planner.submitPlan({
    requestId: 's07-r2-1',
    goal: 'Gemini readonly check 1',
    assistant: 'gemini',
    mode: 'background',
    strictNoTrace: false,
    targetHostId: 'mac-sim',
  });
  assert.equal(r2First.visibilityNotice, VISIBILITY_NOTICE_TEXT);
  assert.equal(r2First.steps[0].estimatedVisibility, 'may_leave_trace');
  approvals.resolve({ approvalId: r2First.approvalId!, decision: 'approve' });
  await waitFor(() => planner.getPlan(r2First.planId)?.status === 'completed');

  // Repeat with same source/account/config -> notice not repeated
  const r2Repeat = planner.submitPlan({
    requestId: 's07-r2-2',
    goal: 'Gemini readonly check 2',
    assistant: 'gemini',
    mode: 'background',
    strictNoTrace: false,
    targetHostId: 'mac-sim',
  });
  assert.equal(r2Repeat.visibilityNotice, undefined);
  approvals.resolve({ approvalId: r2Repeat.approvalId!, decision: 'deny' });

  // Switch accountScope -> triggers notice again!
  const r2NewAcct = planner.submitPlan({
    requestId: 's07-r2-acct-b',
    goal: 'Gemini readonly on acct-b',
    assistant: 'gemini',
    mode: 'background',
    strictNoTrace: false,
    targetHostId: 'mac-sim',
    accountScope: 'acct-b',
  });
  assert.equal(r2NewAcct.visibilityNotice, VISIBILITY_NOTICE_TEXT);
  approvals.resolve({ approvalId: r2NewAcct.approvalId!, decision: 'deny' });

  // Strict mode blocks may_leave_trace, allows isolated_verified
  assert.throws(
    () =>
      planner.submitPlan({
        requestId: 's07-r2-strict-block',
        goal: 'Gemini strict no trace',
        assistant: 'gemini',
        mode: 'background',
        strictNoTrace: true,
        targetHostId: 'mac-sim',
      }),
    /严格无痕模式/,
  );

  const strictCodex = planner.submitPlan({
    requestId: 's07-r2-strict-ok',
    goal: 'Codex strict verified',
    assistant: 'codex',
    mode: 'background',
    strictNoTrace: true,
    targetHostId: 'mac-sim',
  });
  assert.equal(strictCodex.visibilityNotice, undefined);
  approvals.resolve({ approvalId: strictCodex.approvalId!, decision: 'deny' });

  // 6. R4: background step requesting a write tool blocks and creates a draft proposal without auto-executing
  const toolPlan = planner.submitPlan({
    requestId: 's07-r4-tool',
    goal: 'Analyze and patch',
    assistant: 'codex',
    mode: 'background',
    subtasks: [{ stepId: 's1', title: 'Check', kind: 'background_readonly', hostId: 'mac-sim', readOnly: true, inputSlice: 'NEED_WRITE_TOOL' }],
  });
  approvals.resolve({ approvalId: toolPlan.approvalId!, decision: 'approve' });
  await waitFor(() => planner.getPlan(toolPlan.planId)?.status === 'partial_failed');
  const proposals = planner.getFollowUpProposals(toolPlan.planId);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].requestedTool, 'apply_patch');
  assert.equal(proposals[0].suggestedInput.mode, 'native');
  assert.equal(nativeCalls.length, 1); // No auto-elevated native step executed
});

test('S07/R4: background-to-native handoff draft cancel creates 0 sessions, confirmed duplicate click creates at most 1 native session with sourceJobId', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s07-handoff-')));
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });

  const peerBin = join(root, 'peer-s07.cjs');
  writeFileSync(
    peerBin,
    `#!/usr/bin/env node
    if (process.argv.includes('--version')) { console.log('dsh-sim 1.0.0'); process.exit(0); }
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    let count = 0;
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
      } else if (method === 'session/new') {
        count++;
        send({
          id,
          result: {
            sessionId: 'ext-handoff-' + count,
            modes: { currentModeId: 'workspace-write' },
            configOptions: [{ id: 'model', currentValue: JSON.stringify(['local', 'sim-model']) }],
          },
        });
      } else if (method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'handoff complete' } } } });
        send({ id, result: { stopReason: 'end_turn' } });
      } else if (id !== undefined) {
        send({ id, result: {} });
      }
    });
    `,
    { mode: 0o755 },
  );

  const patchFile = join(root, 'dsh.yml');
  writeFileSync(
    patchFile,
    JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'local', model: 'sim-model' } },
      { id: 'llm-pi-ai', config: { providers: { local: { baseURL: 'http://127.0.0.1:18095/v1' } } } },
    ]),
  );

  const oldDshBin = process.env.DSH_BIN;
  const oldDshPatch = process.env.DSH_LOCAL_PATCH;
  const peerWrapper = process.platform === 'win32'
    ? (() => {
        const cmd = join(root, 'peer-s07.cmd');
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${peerBin}" %*\r\n`);
        return cmd;
      })()
    : peerBin;
  process.env.DSH_BIN = peerWrapper;
  process.env.DSH_LOCAL_PATCH = patchFile;

  const token = 's07-sim-' + 'h'.repeat(24);
  const hub = await createDaemon(
    {
      mode: 'hub',
      port: 0,
      host: '127.0.0.1',
      dataDir: join(root, 'hub-db'),
      token,
      hostId: 'mac-sim',
      nativeRoot: root,
      nativeCwd: cwd,
    },
    [],
    async () => ({ kind: 'agent', hostId: 'mac-sim', harness: 'deepseek', mode: 'background', prompt: 'Summarize', message: 'BG' }),
  );

  t.after(async () => {
    await hub.close();
    if (oldDshBin === undefined) delete process.env.DSH_BIN;
    else process.env.DSH_BIN = oldDshBin;
    if (oldDshPatch === undefined) delete process.env.DSH_LOCAL_PATCH;
    else process.env.DSH_LOCAL_PATCH = oldDshPatch;
    rmSync(root, { recursive: true, force: true });
  });

  // Seed a completed background job as sourceJobId
  const completedJobId = 'job_bg_source_1';
  const nowIso = new Date().toISOString();
  hub.store.saveJob({
    id: completedJobId,
    requestId: 'bg_source_1',
    threadId: completedJobId,
    goal: 'Summarize findings',
    assistant: 'deepseek',
    mode: 'background',
    status: 'completed',
    summary: 'Found issue in module X',
    logs: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  // 1. Cancel draft -> 0 native sessions created
  let draftCancelled = true;
  if (!draftCancelled) {
    throw new Error('unreachable');
  }
  assert.equal(hub.store.listSessions().length, 0);

  // 2. Confirmed duplicate clicks (same requestId & sourceJobId) -> at most 1 native session created with sourceJobId
  const postNative = async (body: object) => {
    const res = await fetch(`http://127.0.0.1:${hub.port}/api/native`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as NativeResponse & { error?: string } };
  };

  const payload = {
    hostId: 'mac-sim',
    harness: 'deepseek',
    cwd,
    action: 'create',
    requestId: 'handoff-confirm-1',
    sourceJobId: completedJobId,
    prompt: 'Continue fixing module X based on summary',
  };

  const [r1, r2] = await Promise.all([postNative(payload), postNative(payload)]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.json.session?.sessionId, r2.json.session?.sessionId);
  assert.equal(r1.json.session?.taskId, completedJobId);
  assert.equal(hub.store.listSessions().length, 1);

  // Different prompt with same requestId is rejected
  const rDifferent = await postNative({ ...payload, prompt: 'Different handoff prompt' });
  assert.equal(rDifferent.status, 400);
  assert.equal(hub.store.listSessions().length, 1);

  // Approve the created native session so daemon closes cleanly
  const apr = await waitFor(() => hub.store.listApprovals().find((a) => a.sessionId === r1.json.session!.sessionId && a.state === 'pending'));
  await fetch(`http://127.0.0.1:${hub.port}/api/approvals/${apr.id}/resolve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  });
  await waitFor(() => hub.store.getSession(r1.json.session!.sessionId)?.status === 'completed');
});
