import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AssistantJob, HostInfo, SessionEvent, SessionSummary } from '@multiharness/protocol';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { ApprovalGate } from '../src/runtime/approvalGate.js';
import { JobCoordinator } from '../src/runtime/jobCoordinator.js';
import { SessionManager } from '../src/runtime/sessionManager.js';
import { WorktreeManager } from '../src/runtime/worktreeManager.js';
import { SqliteStore } from '../src/store/sqliteStore.js';

function makeHost(): HostInfo {
  return {
    hostId: 'mac-hub',
    name: 'Mac',
    platform: process.platform,
    arch: process.arch,
    mode: 'hub',
    online: true,
    addresses: ['127.0.0.1'],
    harnesses: [
      {
        kind: 'codex',
        displayName: 'Codex CLI',
        available: true,
        acp: true,
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: true,
          interactiveApproval: false,
        },
      },
    ],
    lastSeenAt: new Date().toISOString(),
  };
}

test('SessionManager supports rename, non-destructive branch/fork, and safe rewind', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sess-edit-'));
  const store = new SqliteStore(path.join(dir, 'db.sqlite'));
  const replaced: Array<{ sessionId: string; count: number }> = [];
  const manager = new SessionManager(
    'mac-hub',
    dir,
    store,
    new AdapterRegistry(),
    new ApprovalGate(store),
    new WorktreeManager(),
    {
      onSessionEventsReplaced: (sessionId, events) => {
        replaced.push({ sessionId, count: events.length });
      },
    },
  );
  t.after(async () => {
    await manager.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const now = new Date().toISOString();
  const baseSession: SessionSummary = {
    sessionId: 'ses_origin',
    hostId: 'mac-hub',
    harness: 'simulator',
    address: { hostId: 'mac-hub', harness: 'simulator', sessionId: 'ses_origin' },
    title: 'Original Title',
    cwd: dir,
    externalSessionId: 'ext-should-not-leak',
    status: 'completed',
    requireApprovalBeforeApply: false,
    promptTokens: 10,
    completionTokens: 20,
    totalTokens: 30,
    createdAt: now,
    updatedAt: now,
  };
  store.upsertSession(baseSession);

  const evs: SessionEvent[] = [
    { id: 'evt_1', sessionId: 'ses_origin', address: baseSession.address, ts: now, type: 'chunk', role: 'system', text: '[Prompt] First\n' },
    { id: 'evt_2', sessionId: 'ses_origin', address: baseSession.address, ts: now, type: 'chunk', role: 'assistant', text: 'Answer 1' },
    { id: 'evt_3', sessionId: 'ses_origin', address: baseSession.address, ts: now, type: 'chunk', role: 'system', text: '[Prompt] Second\n' },
    { id: 'evt_4', sessionId: 'ses_origin', address: baseSession.address, ts: now, type: 'chunk', role: 'assistant', text: 'Answer 2' },
  ];
  for (const ev of evs) store.appendEvent(ev);

  // Rename + branchLabel
  const renamed = manager.updateSession('ses_origin', { title: 'Renamed Session', branchLabel: '主线' });
  assert.equal(renamed.title, 'Renamed Session');
  assert.equal(renamed.branchLabel, '主线');

  // Fork up to evt_2 strictly strips externalSessionId and keeps origin intact
  const forked = await manager.forkSession('ses_origin', { upToEventId: 'evt_2', branchLabel: '探索分支' });
  assert.notEqual(forked.session.sessionId, 'ses_origin');
  assert.equal(forked.session.parentSessionId, 'ses_origin');
  assert.equal(forked.session.forkedFromEventId, 'evt_2');
  assert.equal(forked.session.branchLabel, '探索分支');
  assert.equal(forked.session.externalSessionId, undefined);
  assert.equal(forked.session.native, undefined);
  assert.equal(forked.events.length, 3); // 2 copied + 1 [Branch] marker
  assert.equal(store.listSessionEvents('ses_origin').length, 4);

  // Rewind default (last turn)
  const rewound1 = await manager.rewindSession('ses_origin', {});
  assert.equal(rewound1.events.length, 2);
  assert.equal(rewound1.session.rewindCount, 1);
  assert.equal(rewound1.session.externalSessionId, undefined);

  // Rewind beforeEventId evt_1 clears everything
  const rewound2 = await manager.rewindSession('ses_origin', { beforeEventId: 'evt_1' });
  assert.equal(rewound2.events.length, 0);
  assert.equal(rewound2.session.rewindCount, 2);

  // Refuse rewind on running session
  store.upsertSession({ ...baseSession, sessionId: 'ses_run', address: { ...baseSession.address, sessionId: 'ses_run' }, status: 'running' });
  await assert.rejects(() => manager.rewindSession('ses_run', {}), /正在执行或等待审批/);

  // Refuse rewind on native external session (must branch instead)
  store.upsertSession({
    ...baseSession,
    sessionId: 'ses_nat',
    address: { ...baseSession.address, sessionId: 'ses_nat' },
    status: 'completed',
    native: { state: 'managed' },
  });
  await assert.rejects(() => manager.rewindSession('ses_nat', {}), /原生外部会话不支持直接回退/);

  // Forking a native session succeeds and strips native/externalSessionId
  const forkedNat = await manager.forkSession('ses_nat', {});
  assert.equal(forkedNat.session.native, undefined);
  assert.equal(forkedNat.session.externalSessionId, undefined);
  assert.equal(forkedNat.session.parentSessionId, 'ses_nat');
  assert.ok(replaced.length >= 3);
});

test('JobCoordinator supports forkThread and rewindThread with in-flight guards', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-job-edit-'));
  const store = new SqliteStore(path.join(dir, 'db.sqlite'));
  const snapshots: number[] = [];
  const host = makeHost();
  store.upsertHost(host);

  const coordinator = new JobCoordinator({
    hubHostId: 'mac-hub',
    store,
    approvals: new ApprovalGate(store),
    hosts: () => [host],
    publish: () => {},
    publishAll: (jobs) => snapshots.push(jobs.length),
    dispatch: async () => undefined,
    plan: async () => ({ kind: 'reply', message: 'planned reply' }),
  });
  t.after(async () => {
    await coordinator.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const now = new Date().toISOString();
  const t1: AssistantJob = {
    id: 'job_1',
    requestId: '1',
    threadId: 'job_1',
    goal: 'Turn 1',
    assistant: 'codex',
    status: 'completed',
    summary: 'Reply 1',
    logs: [],
    createdAt: now,
    updatedAt: now,
  };
  const t2: AssistantJob = {
    id: 'job_2',
    requestId: '2',
    threadId: 'job_1',
    goal: 'Turn 2',
    assistant: 'codex',
    status: 'completed',
    summary: 'Reply 2',
    logs: [],
    createdAt: now,
    updatedAt: now,
  };
  store.saveJob(t1);
  store.saveJob(t2);

  // Fork up to Turn 1 without mutating original thread
  const forked = coordinator.forkThread({ sourceThreadId: 'job_1', upToJobId: 'job_1' });
  assert.notEqual(forked.threadId, 'job_1');
  assert.equal(forked.jobs.length, 1);
  assert.equal(forked.jobs[0].parentThreadId, 'job_1');
  assert.equal(forked.jobs[0].forkedFromJobId, 'job_1');
  assert.equal(forked.jobs[0].goal, 'Turn 1');
  assert.equal(store.listThreadJobsChronological('job_1').length, 2);

  // Rewind Turn 2
  const rewound = coordinator.rewindThread({ threadId: 'job_1', upToJobId: 'job_1' });
  assert.equal(rewound.removedCount, 1);
  assert.equal(rewound.jobs.length, 1);
  assert.equal(rewound.jobs[0].id, 'job_1');

  // Refuse rewind if target job is still in-flight
  store.saveJob({ ...t2, id: 'job_3', requestId: '3', status: 'running' });
  assert.throws(() => coordinator.rewindThread({ threadId: 'job_1', upToJobId: 'job_1' }), /仍在执行或等待审批/);
  assert.ok(snapshots.length >= 2);
});

test('JobCoordinator enforces strictNoTrace for background agent dispatches', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-job-strict-'));
  const store = new SqliteStore(path.join(dir, 'db.sqlite'));
  let isolation: 'unverified' | 'isolated_verified' = 'unverified';
  const getHost = (): HostInfo => ({
    ...makeHost(),
    capabilities: [
      {
        scopeKey: 'mac-hub:default:codex_cli',
        hostId: 'mac-hub',
        sourceKind: 'codex_cli',
        harness: 'codex',
        accountScope: 'default',
        availability: 'ready',
        canDiscover: true,
        canReadReplay: true,
        canFollowReadonly: false,
        canContinueSameThread: true,
        canReleaseHandoff: false,
        canLocateExact: false,
        observationMode: 'snapshot_poll',
        granularity: 'full_turn',
        nativeVisibility: 'verified_visible',
        backgroundHistoryIsolation: isolation,
        configHash: 'cfg-test',
        verifiedAt: new Date().toISOString(),
      },
    ],
  });
  store.upsertHost(getHost());

  const coordinator = new JobCoordinator({
    hubHostId: 'mac-hub',
    store,
    approvals: new ApprovalGate(store),
    hosts: () => [getHost()],
    publish: () => {},
    dispatch: async () => undefined,
    plan: async () => ({
      kind: 'agent',
      hostId: 'mac-hub',
      harness: 'codex',
      mode: 'background',
      prompt: 'read-only summary',
      message: '后台执行',
    }),
  });
  t.after(async () => {
    await coordinator.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const waitStatus = async (jobId: string, expected: string[]) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const current = store.getJob(jobId);
      if (current && expected.includes(current.status)) return current;
      await new Promise((r) => setTimeout(r, 15));
    }
    return store.getJob(jobId);
  };

  // Unverified background channel is blocked when strictNoTrace is enabled
  const blocked = coordinator.submit({
    requestId: 'strict_block_1',
    goal: 'run silently',
    assistant: 'codex',
    mode: 'background',
    strictNoTrace: true,
  });
  const blockedDone = await waitStatus(blocked.id, ['failed', 'awaiting_approval', 'completed']);
  assert.equal(blockedDone?.status, 'failed');
  assert.match(blockedDone?.error ?? '', /严格无痕/);
  assert.match(blockedDone?.error ?? '', /isolated_verified/);

  // Verified isolated channel proceeds to awaiting_approval
  isolation = 'isolated_verified';
  const allowed = coordinator.submit({
    requestId: 'strict_allow_1',
    goal: 'run silently',
    assistant: 'codex',
    mode: 'background',
    strictNoTrace: true,
  });
  const allowedDone = await waitStatus(allowed.id, ['failed', 'awaiting_approval', 'completed']);
  assert.equal(allowedDone?.status, 'awaiting_approval');
  assert.equal(allowedDone?.strictNoTrace, true);
});

test('editProjectGroup tracks default/note and JobCoordinator resolves workspace cwd', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-ws-route-'));
  const store = new SqliteStore(path.join(dir, 'db.sqlite'));
  const host = makeHost();
  store.upsertHost(host);

  const g1 = store.editProjectGroup({
    action: 'save',
    name: 'Alpha',
    members: [{ hostId: 'mac-hub', cwd: '/work/alpha' }],
    isDefault: true,
    note: '主项目',
  }).saved!;
  assert.equal(g1.isDefault, true);
  assert.equal(g1.note, '主项目');

  const g2Res = store.editProjectGroup({
    action: 'save',
    name: 'Beta',
    members: [{ hostId: 'mac-hub', cwd: '/work/beta' }],
    isDefault: true,
  });
  const g2 = g2Res.saved!;
  assert.equal(g2.isDefault, true);
  assert.equal(g2Res.groups.find((g) => g.id === g1.id)?.isDefault, undefined);

  const gUnbound = store.editProjectGroup({
    action: 'save',
    name: 'WinOnly',
    members: [{ hostId: 'mac-hub', cwd: '/work/other' }],
  }).saved!;
  // Add a fake second host and bind only to it
  const winHost: HostInfo = { ...host, hostId: 'win-spoke', name: 'BBK', platform: 'win32', mode: 'spoke' };
  store.upsertHost(winHost);
  const gWin = store.editProjectGroup({
    action: 'save',
    id: gUnbound.id,
    revision: gUnbound.revision,
    name: 'WinOnly',
    members: [{ hostId: 'win-spoke', cwd: 'C:\\work\\winonly' }],
  }).saved!;

  const coordinator = new JobCoordinator({
    hubHostId: 'mac-hub',
    store,
    approvals: new ApprovalGate(store),
    hosts: () => [host, winHost],
    publish: () => {},
    dispatch: async () => undefined,
    plan: async (input) => ({
      kind: 'agent',
      hostId: 'mac-hub',
      harness: 'codex',
      mode: 'native',
      prompt: input.goal,
      message: '原生执行',
      ...(input.goal.includes('use-alpha') ? { projectGroupId: g1.id } : {}),
    }),
  });
  t.after(async () => {
    await coordinator.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const waitDone = async (jobId: string) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const current = store.getJob(jobId);
      if (current && current.status !== 'planning') return current;
      await new Promise((r) => setTimeout(r, 15));
    }
    return store.getJob(jobId);
  };

  // Explicit projectGroupId resolves its host directory
  const j1 = await waitDone(
    coordinator.submit({
      requestId: 'ws_explicit',
      goal: 'check repo',
      assistant: 'codex',
      mode: 'native',
      projectGroupId: g1.id,
    }).id,
  );
  assert.equal(j1?.status, 'awaiting_approval');
  assert.equal(j1?.plan?.kind, 'agent');
  if (j1?.plan?.kind === 'agent') {
    assert.equal(j1.plan.cwd, '/work/alpha');
    assert.equal(j1.plan.projectGroupId, g1.id);
  }

  // Planner-selected projectGroupId resolves matching host directory
  const j2 = await waitDone(
    coordinator.submit({
      requestId: 'ws_planner',
      goal: 'use-alpha please',
      assistant: 'codex',
      mode: 'native',
    }).id,
  );
  assert.equal(j2?.status, 'awaiting_approval');
  if (j2?.plan?.kind === 'agent') {
    assert.equal(j2.plan.cwd, '/work/alpha');
  }

  // Falls back to default workspace group (Beta)
  const j3 = await waitDone(
    coordinator.submit({
      requestId: 'ws_default',
      goal: 'default project',
      assistant: 'codex',
      mode: 'native',
    }).id,
  );
  assert.equal(j3?.status, 'awaiting_approval');
  if (j3?.plan?.kind === 'agent') {
    assert.equal(j3.plan.cwd, '/work/beta');
  }

  // Explicit projectGroupId unbound on target host fails with a clear message
  const j4 = await waitDone(
    coordinator.submit({
      requestId: 'ws_unbound',
      goal: 'check win only',
      assistant: 'codex',
      mode: 'native',
      projectGroupId: gWin.id,
    }).id,
  );
  assert.equal(j4?.status, 'failed');
  assert.match(j4?.error ?? '', /尚未在 Mac 上绑定工作目录/);
});

test('editProjectGroup validates scope/permissions and JobCoordinator injects workspace constraints', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-ws-scope-'));
  const store = new SqliteStore(path.join(dir, 'db.sqlite'));
  const host = makeHost();
  store.upsertHost(host);

  assert.throws(
    () =>
      store.editProjectGroup({
        action: 'save',
        name: 'BadTraversal',
        members: [{ hostId: 'mac-hub', cwd: '/work/bad', focusPaths: ['../secret'] }],
      }),
    /越界路径/,
  );
  assert.throws(
    () =>
      store.editProjectGroup({
        action: 'save',
        name: 'BadAbs',
        members: [{ hostId: 'mac-hub', cwd: '/work/bad', excludePaths: ['/etc/passwd'] }],
      }),
    /相对/,
  );

  const scoped = store.editProjectGroup({
    action: 'save',
    name: 'ScopedApp',
    accessMode: 'readonly',
    members: [
      {
        hostId: 'mac-hub',
        cwd: '/work/scoped',
        focusPaths: ['./packages/daemon/', 'docs/'],
        excludePaths: ['dist', 'node_modules', '.env'],
      },
    ],
  }).saved!;

  assert.equal(scoped.accessMode, 'readonly');
  assert.deepEqual(scoped.members[0].focusPaths, ['packages/daemon', 'docs']);
  assert.deepEqual(scoped.members[0].excludePaths, ['dist', 'node_modules', '.env']);

  const plain = store.editProjectGroup({
    action: 'save',
    name: 'PlainApp',
    members: [{ hostId: 'mac-hub', cwd: '/work/plain' }],
  }).saved!;

  const coordinator = new JobCoordinator({
    hubHostId: 'mac-hub',
    store,
    approvals: new ApprovalGate(store),
    hosts: () => [host],
    publish: () => {},
    dispatch: async () => undefined,
    plan: async (input) => ({
      kind: 'agent',
      hostId: 'mac-hub',
      harness: 'codex',
      mode: 'native',
      prompt: input.goal,
      message: '原生执行',
    }),
  });
  t.after(async () => {
    await coordinator.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const waitDone = async (jobId: string) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const current = store.getJob(jobId);
      if (current && current.status !== 'planning') return current;
      await new Promise((r) => setTimeout(r, 15));
    }
    return store.getJob(jobId);
  };

  const jScoped = await waitDone(
    coordinator.submit({
      requestId: 'ws_scoped_1',
      goal: 'find token bug',
      assistant: 'codex',
      mode: 'native',
      projectGroupId: scoped.id,
    }).id,
  );
  assert.equal(jScoped?.status, 'awaiting_approval');
  if (jScoped?.plan?.kind === 'agent') {
    assert.match(jScoped.plan.prompt, /\[MultiHarness 项目工作区约束\]/);
    assert.match(jScoped.plan.prompt, /仅只读/);
    assert.match(jScoped.plan.prompt, /packages\/daemon, docs/);
    assert.match(jScoped.plan.prompt, /dist, node_modules, \.env/);
    assert.match(jScoped.plan.prompt, /find token bug$/);
  }

  const jPlain = await waitDone(
    coordinator.submit({
      requestId: 'ws_plain_1',
      goal: 'plain prompt',
      assistant: 'codex',
      mode: 'native',
      projectGroupId: plain.id,
    }).id,
  );
  assert.equal(jPlain?.status, 'awaiting_approval');
  if (jPlain?.plan?.kind === 'agent') {
    assert.equal(jPlain.plan.prompt, 'plain prompt');
  }
});

test('AssistantMemory persists across calls and JobCoordinator injects memory + live project snapshots', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-mem-snap-'));
  const store = new SqliteStore(path.join(dir, 'db.sqlite'));
  const host = makeHost();
  store.upsertHost(host);

  const empty = store.getAssistantMemory();
  assert.equal(empty.notes, '');
  assert.deepEqual(empty.items, []);

  store.editAssistantMemory({ action: 'save_notes', notes: 'Mac 开发，Windows 训练' });
  const afterAdd = store.editAssistantMemory({
    action: 'add_item',
    category: 'preference',
    content: '回答简洁先给结论',
  });
  assert.equal(afterAdd.items.length, 1);
  assert.equal(afterAdd.items[0].category, 'preference');

  const projA = store.editProjectGroup({
    action: 'save',
    name: 'ProjA',
    accessMode: 'readonly',
    members: [{ hostId: 'mac-hub', cwd: '/work/proja' }],
  }).saved!;
  const projB = store.editProjectGroup({
    action: 'save',
    name: 'ProjB',
    members: [{ hostId: 'mac-hub', cwd: '/work/projb' }],
  }).saved!;

  const now = new Date().toISOString();
  store.upsertSession({
    sessionId: 'ses_proja_1',
    hostId: 'mac-hub',
    harness: 'codex',
    address: { hostId: 'mac-hub', harness: 'codex', sessionId: 'ses_proja_1' },
    title: 'Fix auth bug',
    cwd: '/work/proja',
    status: 'awaiting_approval',
    requireApprovalBeforeApply: true,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    createdAt: now,
    updatedAt: now,
  });
  store.upsertApproval({
    id: 'apr_proja_1',
    sessionId: 'ses_proja_1',
    address: { hostId: 'mac-hub', harness: 'codex', sessionId: 'ses_proja_1' },
    title: 'Apply patch',
    description: 'Patch auth',
    commandOrAction: 'edit',
    risk: 'medium',
    state: 'pending',
    createdAt: now,
  });

  let captured: {
    notes?: string;
    itemCount?: number;
    attachedCount?: number;
    projAPending?: number;
    projASession?: string;
  } = {};

  const coordinator = new JobCoordinator({
    hubHostId: 'mac-hub',
    store,
    approvals: new ApprovalGate(store),
    hosts: () => [host],
    publish: () => {},
    dispatch: async () => undefined,
    plan: async (input) => {
      const snapA = input.projectSnapshots?.find((p) => p.id === projA.id);
      captured = {
        notes: input.assistantMemory?.notes,
        itemCount: input.assistantMemory?.items.length,
        attachedCount: input.projectSnapshots?.filter((p) => p.attached).length,
        projAPending: snapA?.directories[0]?.pendingApprovals,
        projASession: snapA?.directories[0]?.recentSessions[0]?.title,
      };
      return { kind: 'reply', message: 'summary ok' };
    },
  });
  t.after(async () => {
    await coordinator.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const job = coordinator.submit({
    requestId: 'mem_multi_1',
    goal: 'compare ProjA and ProjB status',
    assistant: 'codex',
    attachedProjectIds: [projA.id, projB.id],
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (store.getJob(job.id)?.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(captured.notes, 'Mac 开发，Windows 训练');
  assert.equal(captured.itemCount, 1);
  assert.equal(captured.attachedCount, 2);
  assert.equal(captured.projAPending, 1);
  assert.equal(captured.projASession, 'Fix auth bug');

  const afterRemove = store.editAssistantMemory({ action: 'remove_item', id: afterAdd.items[0].id });
  assert.equal(afterRemove.items.length, 0);
});
