import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ApprovalDecision, SessionStatus, SessionSummary } from '@multiharness/protocol';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { ApprovalGate } from '../src/runtime/approvalGate.js';
import { MailboxRouter } from '../src/runtime/mailboxRouter.js';
import { CollabOrchestrator } from '../src/runtime/orchestrator.js';
import { SessionManager } from '../src/runtime/sessionManager.js';
import { WorktreeManager } from '../src/runtime/worktreeManager.js';
import { SqliteStore } from '../src/store/sqliteStore.js';

function fixture(t: TestContext) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-workflow-'));
  const store = new SqliteStore(cwd);
  const gate = new ApprovalGate(store);
  const registry = new AdapterRegistry();
  const manager = new SessionManager('mac', cwd, store, registry, gate, new WorktreeManager(cwd));
  t.after(async () => {
    await manager.shutdown();
    store.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, store, gate, registry, manager };
}

test('a missing directory or a failed isolated worktree never falls back to the default checkout', async t => {
  const { cwd, store, manager } = fixture(t);
  const input = { harness: 'simulator' as const, prompt: 'inspect' };
  await assert.rejects(manager.createSession({ ...input, cwd: path.join(cwd, 'missing') }), /找不到工作目录/);
  await assert.rejects(manager.createSession({ ...input, useWorktree: true }), /Git/);
  await assert.rejects(manager.createSession({ ...input, hostId: 'bbk' }), /mismatch/);
  assert.equal(store.listSessions().length, 0);
});

test('denial never starts a CLI and an invalid approval cannot unblock it', async t => {
  const { store, gate, registry, manager } = fixture(t);
  let launched = false;
  registry.get('codex').runTurn = async () => {
    launched = true;
    throw new Error('CLI should be gated');
  };
  const session = await manager.createSession({ harness: 'codex', prompt: 'test', requireApprovalBeforeApply: true });
  const approvalId = store.listApprovals()[0].id;
  assert.throws(() => gate.resolve({ approvalId, decision: 'invalid' as ApprovalDecision }), /Invalid/);
  assert.equal(store.getApproval(approvalId)?.state, 'pending');
  gate.resolve({ approvalId, decision: 'deny' });
  assert.equal((await manager.waitForIdle(session.sessionId))?.status, 'failed');
  assert.equal(launched, false);
  assert.equal(gate.resolve({ approvalId, decision: 'approve' }).state, 'denied');
});

test('abort cancels pending approval and every queued turn; startup expires orphaned local decisions', async t => {
  const { cwd, store, gate, registry, manager } = fixture(t);
  const session = await manager.createSession({ harness: 'codex', prompt: 'first', requireApprovalBeforeApply: true });
  const waiting = store.getSession(session.sessionId)!;
  const approval = store.listApprovals()[0];
  await manager.sendPrompt(session.sessionId, 'queued behind approval');
  await manager.abortSession(session.sessionId);
  assert.equal((await manager.waitForIdle(session.sessionId))?.status, 'aborted');
  assert.equal(store.listApprovals().length, 1);
  assert.equal(store.getApproval(approval.id)?.state, 'expired');
  assert.equal(gate.hasPending(approval.id), false);

  store.upsertSession(waiting);
  store.upsertApproval(approval);
  const other = { ...waiting, hostId: 'bbk', sessionId: 'other', address: { ...waiting.address, hostId: 'bbk', sessionId: 'other' } };
  store.upsertSession(other);
  const afterRestart = new SessionManager('mac', cwd, store, registry, gate, new WorktreeManager(cwd));
  assert.equal(store.getSession(waiting.sessionId)?.status, 'failed');
  assert.equal(store.getApproval(approval.id)?.state, 'expired');
  assert.equal(store.getSession('other')?.status, 'awaiting_approval');
  await assert.rejects(afterRestart.sendPrompt('other', 'hello'), /not found/);
  await afterRestart.shutdown();
});

test('time-limited waits do not advance a running or approval-blocked step; target directories stay local', async t => {
  const { cwd, store, gate } = fixture(t);
  const launched: Array<string | undefined> = [];
  const checkpoints: SessionStatus[] = ['running', 'awaiting_approval', 'completed'];
  const orchestrator = new CollabOrchestrator({
    hubHostId: 'mac', defaultCwd: cwd, store, approvalGate: gate, mailboxRouter: new MailboxRouter(store),
    dispatchCreateSession: async input => {
      launched.push(input.cwd);
      const sessionId = 's' + launched.length;
      const address = { hostId: input.hostId!, harness: input.harness, sessionId };
      const now = new Date().toISOString();
      const session: SessionSummary = {
        ...address, address, taskId: input.taskId, title: 'test', cwd, status: 'running',
        requireApprovalBeforeApply: false, promptTokens: 0, completionTokens: 0, totalTokens: 0,
        createdAt: now, updatedAt: now,
      };
      store.upsertSession(session);
      return session;
    },
    waitForSessionDone: async sessionId => {
      if (checkpoints.length) assert.deepEqual(launched, [cwd]);
      return { ...store.getSession(sessionId)!, status: checkpoints.shift() ?? 'completed' };
    },
  });
  const finished = new Promise<void>(resolve => orchestrator.onTaskUpdate(task => {
    if (task.status === 'completed' || task.status === 'failed') resolve();
  }));
  const task = await orchestrator.launchPreset({
    title: 'test', goal: 'goal', useWorktree: false,
    planner: { harness: 'simulator' },
    coder: { hostId: 'bbk', harness: 'simulator', cwd: 'D:/workspace' },
    reviewer: { hostId: 'bbk', harness: 'simulator' },
  });
  await finished;
  assert.equal(store.getTask(task.id)?.status, 'completed');
  assert.deepEqual(launched, [cwd, 'D:/workspace', undefined]);
  assert.equal(checkpoints.length, 0);
  await orchestrator.shutdown();
});
