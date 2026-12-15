import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { MAX_ARTIFACT_BYTES, type SystemSnapshot } from '@multiharness/protocol';
import { createDaemon } from '../src/index.js';

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test('a permission requested offline returns with its session and can be denied after reconnect', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-reconnect-'));
  const token = 'reconnect-test';
  const hub = await createDaemon({
    mode: 'hub-only', port: 0, host: '127.0.0.1', dataDir: path.join(root, 'hub'), token, hostId: 'hub',
  });
  const spoke = await createDaemon({
    mode: 'spoke', hubUrl: `ws://127.0.0.1:${hub.port}/ws/daemon`,
    dataDir: path.join(root, 'spoke'), token, hostId: 'bbk',
  });
  t.after(async () => {
    await spoke.close();
    await hub.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await waitFor(() => hub.wsHub!.hasSpoke('bbk'));
  await spoke.remoteBridge!.close();
  await waitFor(() => !hub.wsHub!.hasSpoke('bbk'));
  const session = await spoke.sessionManager.createSession({
    harness: 'codex', prompt: 'Never launch this CLI', requireApprovalBeforeApply: true,
  });
  const pending = spoke.store.listApprovals()[0];
  assert.equal(hub.store.getApproval(pending.id), null);
  await spoke.remoteBridge!.start();
  await waitFor(() => hub.store.getApproval(pending.id)?.state === 'pending');
  assert.equal(hub.store.getSession(session.sessionId)?.status, 'awaiting_approval');
  const response = await fetch(`http://127.0.0.1:${hub.port}/api/approvals/${pending.id}/resolve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'deny' }),
  });
  assert.equal(response.status, 200);
  await waitFor(() => hub.store.getSession(session.sessionId)?.status === 'failed');
  assert.equal(spoke.store.getApproval(pending.id)?.state, 'denied');
  assert.equal(hub.store.getApproval(pending.id)?.state, 'denied');
});

test('hub-only VPS relay aggregates 2 spoke PCs and executes cross-PC workflow with artifacts & approvals', async () => {
  process.env.SIMULATOR_STEP_MS = '25';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-test-'));
  const hubDir = path.join(tmpRoot, 'hub');
  const homeDir = path.join(tmpRoot, 'pc-home');
  const officeDir = path.join(tmpRoot, 'pc-office');

  const token = 'test-shared-token';
  const hub = await createDaemon({
    mode: 'hub-only',
    port: 0,
    host: '127.0.0.1',
    dataDir: hubDir,
    token,
    hostId: 'vps-relay',
    hostName: 'VPS Relay',
  });

  const hubWsUrl = `ws://127.0.0.1:${hub.port}/ws/daemon`;
  const hubHttpUrl = `http://127.0.0.1:${hub.port}`;

  const pcHome = await createDaemon({
    mode: 'spoke',
    hubUrl: hubWsUrl,
    dataDir: homeDir,
    token,
    hostId: 'pc-home',
    hostName: 'Home PC',
  });

  const pcOffice = await createDaemon({
    mode: 'spoke',
    hubUrl: hubWsUrl,
    dataDir: officeDir,
    token,
    hostId: 'pc-office',
    hostName: 'Office PC',
  });

  const clientWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/client?token=${token}`);
  let initialSnapshot: SystemSnapshot | null = null;
  clientWs.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as { type: string; snapshot?: SystemSnapshot };
    if (frame.type === 'snapshot' && frame.snapshot) {
      initialSnapshot = frame.snapshot;
    }
  });

  try {
    await waitFor(() => Boolean(initialSnapshot));
    await waitFor(async () => {
      const snap = await hub.getSnapshot();
      const online = snap.hosts.filter((h) => h.online).map((h) => h.hostId);
      return online.includes('vps-relay') && online.includes('pc-home') && online.includes('pc-office');
    });

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 1. hub-only rejects running sessions on the relay node itself
    const relayRes = await fetch(`${hubHttpUrl}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        hostId: 'vps-relay',
        harness: 'simulator',
        prompt: 'Should fail on relay',
      }),
    });
    assert.equal(relayRes.status, 400);

    // 2. Oversized artifact (>1MB) is rejected cleanly
    const bigArtifactRes = await fetch(`${hubHttpUrl}/api/mailbox`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        to: 'broadcast',
        topic: 'Oversized test',
        payload: 'too big',
        autoDeliver: false,
        artifacts: [
          {
            name: 'huge.txt',
            kind: 'text',
            mimeType: 'text/plain',
            content: 'x'.repeat(MAX_ARTIFACT_BYTES + 10),
          },
        ],
      }),
    });
    assert.equal(bigArtifactRes.status, 400);

    // 3. Launch 3-step cross-PC workflow: pc-home -> pc-office -> pc-home
    const launchRes = await fetch(`${hubHttpUrl}/api/tasks/preset`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Cross-PC Integration Pipeline',
        goal: 'Build and review remote module',
        useWorktree: false,
        requireHandoffApproval: true,
        planner: { hostId: 'pc-home', harness: 'simulator' },
        coder: { hostId: 'pc-office', harness: 'simulator' },
        reviewer: { hostId: 'pc-home', harness: 'simulator' },
      }),
    });
    assert.equal(launchRes.status, 201);
    const { task } = (await launchRes.json()) as { task: { id: string } };

    // Auto-approve any pending approvals as they arise during the 3-step cross-PC workflow
    const approvedIds = new Set<string>();
    try {
      await waitFor(async () => {
        const snap = await hub.getSnapshot();
        for (const apr of snap.approvals) {
          if (apr.state === 'pending' && !approvedIds.has(apr.id)) {
            approvedIds.add(apr.id);
            const r = await fetch(`${hubHttpUrl}/api/approvals/${apr.id}/resolve`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ decision: 'approve', resolvedBy: 'integration-test' }),
            });
            assert.equal(r.status, 200);
          }
        }
        const curTask = snap.tasks.find((t) => t.id === task.id);
        return curTask?.status === 'completed' || curTask?.status === 'failed';
      }, 6000);
    } catch (err) {
      const snap = await hub.getSnapshot();
      console.error('DEBUG SNAPSHOT:', JSON.stringify({
        tasks: snap.tasks,
        sessions: snap.sessions.map((s) => ({ id: s.sessionId, host: s.hostId, status: s.status, preview: s.lastMessagePreview })),
        approvals: snap.approvals.map((a) => ({ id: a.id, state: a.state, host: a.address.hostId })),
      }, null, 2));
      throw err;
    }

    const finalSnap = await hub.getSnapshot();
    const completedTask = finalSnap.tasks.find((t) => t.id === task.id);
    assert.equal(completedTask?.status, 'completed');
    assert.equal(completedTask?.steps.length, 3);
    assert.ok(completedTask?.steps.every((s) => s.status === 'completed'));

    // Verify mailbox messages carry handoff artifacts across PCs
    const taskMailbox = finalSnap.mailbox.filter((m) => m.taskId === task.id);
    assert.ok(taskMailbox.length >= 3);
    assert.ok(taskMailbox.some((m) => (m.artifacts?.length ?? 0) > 0));

    // Verify usage ledger aggregated across both spoke PCs
    assert.ok(finalSnap.usage.totals.totalTokens > 0);
    assert.ok(finalSnap.usage.byHost.some((h) => h.hostId === 'pc-home'));
    assert.ok(finalSnap.usage.byHost.some((h) => h.hostId === 'pc-office'));
  } finally {
    clientWs.terminate();
    await pcOffice.close();
    await pcHome.close();
    await hub.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
