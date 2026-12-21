import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_ASSISTANT_PROFILE_ID,
  type AssistantJob,
  type HostInfo,
  type JobDispatch,
  type JobExecution,
} from '@multiharness/protocol';
import { SqliteStore } from '../src/store/sqliteStore.js';
import { ApprovalGate } from '../src/runtime/approvalGate.js';
import { JobCoordinator } from '../src/runtime/jobCoordinator.js';
import { parseAssistantPlan } from '../src/runtime/assistant.js';

function makeHost(hostId: string, name: string, platform: string, online = true): HostInfo {
  return {
    hostId,
    name,
    platform,
    arch: 'x64',
    mode: hostId === 'hub-1' ? 'hub' : 'spoke',
    online,
    addresses: [],
    lastSeenAt: new Date().toISOString(),
    harnesses: [
      {
        kind: 'codex',
        displayName: 'Codex',
        available: true,
        acp: true,
        capabilities: {
          interactiveApproval: false,
          streamingJson: true,
          worktreeSupport: true,
          resumeSession: true,
        },
        assistantModels: [{ id: 'gpt-5', label: 'GPT-5', thinking: ['low', 'medium'], isDefault: true }],
      },
    ],
  };
}

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-multi-asst-'));
  const store = new SqliteStore(dir);
  return {
    dir,
    store,
    cleanup() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('SqliteStore seeds default profile, manages custom profiles, isolates scoped memory, and migrates jobs on delete', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const initial = store.listAssistantProfiles();
    assert.equal(initial.length, 1);
    assert.equal(initial[0].id, DEFAULT_ASSISTANT_PROFILE_ID);
    assert.equal(initial[0].isDefault, true);

    assert.throws(
      () => store.editAssistantProfile({ action: 'delete', id: DEFAULT_ASSISTANT_PROFILE_ID }),
      /不可删除/,
    );

    const created = store.editAssistantProfile({
      action: 'save',
      name: '研发工程领队',
      role: '代码审查与测试协调',
      icon: 'code',
      systemPrompt: '先给结论',
      defaultHarness: 'codex',
      defaultMode: 'native',
      maxParallelSubagents: 3,
      enabledTools: ['local_asr'],
    });
    assert.ok(created.profile);
    const pid = created.profile!.id;
    assert.equal(created.profiles.length, 2);

    // Two-layer memory isolation
    store.editAssistantMemory({ action: 'add_item', scope: 'global', category: 'device', content: '全局共享偏好' });
    store.editAssistantMemory({ action: 'add_item', scope: pid, category: 'workflow', content: '仅工程领队可见' });
    assert.equal(store.getAssistantMemory('global').items.length, 1);
    assert.equal(store.getAssistantMemory('global').items[0].content, '全局共享偏好');
    assert.equal(store.getAssistantMemory(pid).items.length, 1);
    assert.equal(store.getAssistantMemory(pid).items[0].content, '仅工程领队可见');
    assert.equal(store.listAssistantScopedMemories()[pid]?.items.length, 1);

    // Job under custom profile migrates to default on delete
    const job: AssistantJob = {
      id: 'job_test1',
      requestId: 'test1',
      threadId: 'job_test1',
      profileId: pid,
      goal: '检查构建',
      assistant: 'codex',
      status: 'completed',
      logs: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.saveJob(job);

    const deleted = store.editAssistantProfile({ action: 'delete', id: pid });
    assert.equal(deleted.profiles.length, 1);
    assert.equal(store.getAssistantMemory(pid).items.length, 0);
    assert.equal(store.getJob('job_test1')?.profileId, DEFAULT_ASSISTANT_PROFILE_ID);
    assert.equal(store.getAssistantMemory('global').items.length, 1);
  } finally {
    cleanup();
  }
});

test('parseAssistantPlan validates swarm plans strictly and rejects unsafe fields', () => {
  const hostA = makeHost('hub-1', 'Alpha', 'darwin');
  const hostB = makeHost('spoke-2', 'Beta', 'win32');
  const hosts = [hostA, hostB];
  const groups = [{ id: 'grp-1', name: 'Demo', members: [{ hostId: 'spoke-2', cwd: 'C:\\demo' }], revision: 1 }];

  const valid = parseAssistantPlan(
    JSON.stringify({
      kind: 'swarm',
      message: '并行分析两台设备状态',
      synthesize: true,
      subtasks: [
        { subtaskId: 's1', label: '检查主机 A', hostId: 'Alpha', harness: 'codex', mode: 'background', prompt: '汇报 A' },
        { subtaskId: 's2', label: '检查主机 B', hostId: 'spoke-2', harness: 'codex', mode: 'native', projectGroupId: 'grp-1', prompt: '汇报 B' },
      ],
    }),
    hosts,
    groups,
    new Set(),
    3,
  );
  assert.equal(valid.kind, 'swarm');
  if (valid.kind === 'swarm') {
    assert.equal(valid.subtasks.length, 2);
    assert.equal(valid.subtasks[0].hostId, 'hub-1');
    assert.equal(valid.subtasks[1].projectGroupId, 'grp-1');
  }

  // Reject single subtask, >cap subtasks, raw cwd, duplicate id, offline host, extra top key
  const invalidCases = [
    { kind: 'swarm', message: 'bad', subtasks: [{ subtaskId: 's1', label: 'one', hostId: 'hub-1', harness: 'codex', prompt: 'x' }] },
    {
      kind: 'swarm',
      message: 'bad',
      extra: true,
      subtasks: [
        { subtaskId: 's1', label: 'one', hostId: 'hub-1', harness: 'codex', prompt: 'x' },
        { subtaskId: 's2', label: 'two', hostId: 'spoke-2', harness: 'codex', prompt: 'y' },
      ],
    },
    {
      kind: 'swarm',
      message: 'bad',
      subtasks: [
        { subtaskId: 's1', label: 'one', hostId: 'hub-1', harness: 'codex', prompt: 'x', cwd: '/tmp' },
        { subtaskId: 's2', label: 'two', hostId: 'spoke-2', harness: 'codex', prompt: 'y' },
      ],
    },
    {
      kind: 'swarm',
      message: 'bad',
      subtasks: [
        { subtaskId: 's1', label: 'one', hostId: 'hub-1', harness: 'codex', prompt: 'x' },
        { subtaskId: 's1', label: 'dup', hostId: 'spoke-2', harness: 'codex', prompt: 'y' },
      ],
    },
    {
      kind: 'swarm',
      message: 'bad',
      subtasks: [
        { subtaskId: 's1', label: 'one', hostId: 'hub-1', harness: 'codex', prompt: 'x' },
        { subtaskId: 's2', label: 'two', hostId: 'spoke-2', harness: 'codex', projectGroupId: 'missing', prompt: 'y' },
      ],
    },
  ];
  for (const bad of invalidCases) {
    assert.throws(() => parseAssistantPlan(JSON.stringify(bad), hosts, groups, new Set(), 3));
  }
  assert.throws(() =>
    parseAssistantPlan(
      JSON.stringify({
        kind: 'swarm',
        message: 'offline',
        subtasks: [
          { subtaskId: 's1', label: 'one', hostId: 'hub-1', harness: 'codex', prompt: 'x' },
          { subtaskId: 's2', label: 'two', hostId: 'spoke-2', harness: 'codex', prompt: 'y' },
        ],
      }),
      [hostA, { ...hostB, online: false }],
      groups,
    ),
  );
});

test('JobCoordinator executes swarm subtasks in parallel, injects leader/scoped memory, synthesizes, and handles partial failure', async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const approvals = new ApprovalGate(store);
    const hostA = makeHost('hub-1', 'Alpha', 'darwin');
    const hostB = makeHost('spoke-2', 'Beta', 'win32');
    const hosts = [hostA, hostB];

    const createdProfile = store.editAssistantProfile({
      action: 'save',
      name: '调研领队',
      role: '并行收集多端事实',
      systemPrompt: '输出要点清单',
      maxParallelSubagents: 3,
    }).profile!;
    store.editAssistantMemory({ action: 'add_item', scope: 'global', content: '全局约定A' });
    store.editAssistantMemory({ action: 'add_item', scope: createdProfile.id, content: '专属约定B' });

    const seenPlanInputs: Array<{ profileName?: string; globalItems: number; profileItems: number }> = [];
    const dispatched: JobDispatch[] = [];
    let synthCalled = 0;

    const coordinator = new JobCoordinator({
      hubHostId: 'hub-1',
      store,
      approvals,
      hosts: () => hosts,
      publish() {},
      dispatch: async () => undefined,
      dispatchExecution: async (dispatch) => {
        dispatched.push(dispatch);
        return { id: dispatch.id, plan: dispatch.plan, status: 'running' };
      },
      plan: async (input) => {
        seenPlanInputs.push({
          profileName: input.profile?.name,
          globalItems: input.assistantMemory?.items.length ?? 0,
          profileItems: input.profileMemory?.items.length ?? 0,
        });
        return {
          kind: 'swarm',
          message: '并行查两台设备',
          synthesize: true,
          subtasks: [
            { subtaskId: 's1', label: '查 Alpha', hostId: 'hub-1', harness: 'codex', mode: 'background', prompt: 'Alpha 概况' },
            { subtaskId: 's2', label: '查 Beta', hostId: 'spoke-2', harness: 'codex', mode: 'background', prompt: 'Beta 概况' },
          ],
        };
      },
      synthesize: async ({ subtasks }) => {
        synthCalled += 1;
        return `汇总(${subtasks.map((s) => `${s.label}:${s.status}`).join(',')})`;
      },
    });

    const job = coordinator.submit({
      requestId: 'swarm_1',
      profileId: createdProfile.id,
      goal: '对比两台机器',
      assistant: 'codex',
      model: 'gpt-5',
      thinking: 'low',
    });

    // Wait for awaiting_approval
    for (let i = 0; i < 40 && store.getJob(job.id)?.status !== 'awaiting_approval'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const awaiting = store.getJob(job.id)!;
    assert.equal(awaiting.status, 'awaiting_approval');
    assert.equal(seenPlanInputs[0].profileName, '调研领队');
    assert.equal(seenPlanInputs[0].globalItems, 1);
    assert.equal(seenPlanInputs[0].profileItems, 1);

    const approval = store.getApproval(awaiting.approvalId!)!;
    assert.equal(approval.boundMeta?.profileName, '调研领队');
    assert.equal(approval.boundMeta?.subtaskCount, '2');

    approvals.resolve({ approvalId: approval.id, decision: 'approve' });
    for (let i = 0; i < 40 && dispatched.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(dispatched.length, 2);
    assert.deepEqual(dispatched.map((d) => d.id).sort(), [`${job.id}_s1`, `${job.id}_s2`]);

    // s1 succeeds, s2 fails -> partial success still synthesizes and completes parent
    const exec1: JobExecution = {
      id: `${job.id}_s1`,
      plan: dispatched.find((d) => d.id === `${job.id}_s1`)!.plan,
      status: 'completed',
      result: { hostId: 'hub-1', hostName: 'Alpha', platform: 'darwin', elapsedMs: 120, exitCode: 0, output: 'Alpha 正常' },
    };
    const exec2: JobExecution = {
      id: `${job.id}_s2`,
      plan: dispatched.find((d) => d.id === `${job.id}_s2`)!.plan,
      status: 'failed',
      error: '连接超时',
    };
    coordinator.accept('hub-1', exec1);
    coordinator.accept('spoke-2', exec2);

    for (let i = 0; i < 40 && store.getJob(job.id)?.status !== 'completed'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const done = store.getJob(job.id)!;
    assert.equal(done.status, 'completed');
    assert.equal(synthCalled, 1);
    assert.equal(done.summary, '汇总(查 Alpha:completed,查 Beta:failed)');
    assert.equal(done.subtasks?.length, 2);
    await coordinator.close();
  } finally {
    cleanup();
  }
});
