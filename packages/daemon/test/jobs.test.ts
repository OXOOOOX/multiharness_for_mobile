import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import type { AssistantJob, JobStatus } from '@multiharness/protocol';
import { createDaemon } from '../src/index.js';
import { JobRunner } from '../src/runtime/jobRunner.js';
import { SqliteStore } from '../src/store/sqliteStore.js';
import { parseDaemonConfig } from '../src/config.js';

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  for (let count = 0; count < 200; count++) {
    const value = read();
    if (value) return value;
    await delay(25);
  }
  throw new Error('Timed out waiting for task state');
}

test('desktop Hub requires approval, runs a single remote epoch and recovers the result after reconnect', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-jobs-'));
  const oldBin = process.env.CODEX_BIN;
  // Only --version runs here. The planner is injected so CI needs no model account.
  process.env.CODEX_BIN = process.execPath;
  let hub: Awaited<ReturnType<typeof createDaemon>> | undefined;
  let spoke: Awaited<ReturnType<typeof createDaemon>> | undefined;
  t.after(async () => {
    await spoke?.close();
    await hub?.close();
    if (oldBin) process.env.CODEX_BIN = oldBin;
    else delete process.env.CODEX_BIN;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const common = { host: '127.0.0.1', port: 0, token: 'test-only' };
  hub = await createDaemon({
    ...common, hostId: 'mac', dataDir: join(dir, 'hub'), desktop: true,
  }, [], async ({ goal }) => ({ kind: 'train-smoke', hostId: 'bbk', message: goal }));
  const url = 'http://127.0.0.1:' + hub.port;
  spoke = await createDaemon({
    ...common, hostId: 'bbk', hostName: 'Windows test node', dataDir: join(dir, 'bbk'),
    hubUrl: 'ws://127.0.0.1:' + hub.port + '/ws/daemon',
  }, []);
  const call = async (path: string, body?: object) => {
    const response = await fetch(url + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, path + ' returned ' + response.status);
    return response.json();
  };
  const state = (id: string, status: JobStatus) => waitFor(() => {
    const job = hub.store.getJob(id);
    return job?.status === status ? job : undefined;
  });
  await waitFor(() => hub.wsHub?.hasSpoke('bbk') || undefined);
  assert.equal(hub.wsHub!.listConnectedSpokes()[0].connection, 'direct');
  assert.equal((await fetch(url + '/api/snapshot', { headers: { Origin: 'https://example.com' } })).status, 403);
  const input = { goal: '在 bbk 上训练一轮', requestId: 'epoch1', assistant: 'codex' };
  const { job } = await call('/api/jobs', input) as { job: AssistantJob };
  const waiting = await state(job.id, 'awaiting_approval');
  assert.equal(spoke.store.getExecution(job.id), undefined);
  const approvePath = '/api/approvals/' + waiting.approvalId + '/resolve';
  await call(approvePath, { decision: 'approve' });
  const completed = await state(job.id, 'completed');
  assert.equal(completed.result?.hostId, 'bbk');
  assert.equal(completed.result?.epochs, 1);
  assert.equal(completed.result?.lossBefore, 10);
  assert.equal(completed.result?.lossAfter, 2.5);
  assert.equal(completed.result?.exitCode, 0);
  assert.equal(hub.store.getExecution(job.id), undefined);
  assert.deepEqual(spoke.store.getExecution(job.id)?.result, completed.result);
  assert.deepEqual((await call('/api/jobs', input)).job, completed);
  assert.deepEqual((await call('/api/jobs/' + job.id)).job, completed);

  const { job: denied } = await call('/api/jobs', { ...input, requestId: 'denied', threadId: job.id });
  const pending = await state(denied.id, 'awaiting_approval');
  await call('/api/approvals/' + pending.approvalId + '/resolve', { decision: 'deny' });
  await state(denied.id, 'denied');
  assert.equal(spoke.store.getExecution(denied.id), undefined);

  // A real disconnect suppresses the final execution frame. Reconcile by ID on registration.
  const bridge = spoke.remoteBridge!;
  const send = bridge.send.bind(bridge);
  const { job: offline } = await call('/api/jobs', { ...input, requestId: 'disconnect' });
  const queued = await state(offline.id, 'awaiting_approval');
  bridge.send = frame => {
    if (frame.type === 'execution_update' && frame.execution.status === 'running') {
      send(frame);
      void bridge.close();
    } else send(frame);
  };
  await call('/api/approvals/' + queued.approvalId + '/resolve', { decision: 'approve' });
  await state(offline.id, 'reconnecting');
  await waitFor(() => spoke.store.getExecution(offline.id)?.status === 'completed' || undefined);
  bridge.send = send;
  await bridge.start();
  const restored = await state(offline.id, 'completed');
  assert.deepEqual(restored.result, spoke.store.getExecution(offline.id)?.result);
  assert.equal((await call('/api/snapshot')).jobs.length, 3);
});

test('roaming Spoke checks the Hub before registration and falls back to an isolated tunnel', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-roaming-'));
  const common = { host: '127.0.0.1', port: 0, token: 'roaming-test' };
  const hub = await createDaemon({
    ...common, hostId: 'mac', dataDir: join(dir, 'hub'), desktop: true, tunnelPort: 0,
  }, []);
  const tunnel = '127.0.0.1:' + hub.config.tunnelPort;
  const unrelated = new WebSocketServer({ host: common.host, port: 0 });
  let wrongPeerHeaders = '';
  let receivedMessage = false;
  unrelated.on('connection', (ws, req) => {
    wrongPeerHeaders = JSON.stringify([req.headers, req.url]);
    ws.on('message', () => { receivedMessage = true; });
  });
  await once(unrelated, 'listening');
  const address = unrelated.address();
  assert.ok(address && typeof address === 'object');
  const options = {
    ...common, hostId: 'bbk', dataDir: join(dir, 'bbk'),
    hubUrl: 'ws://127.0.0.1:' + address.port + '/ws/daemon?token=' + common.token,
    fallbackHub: 'ws://' + tunnel + '/ws/daemon',
  };
  const spoke = await createDaemon(options, []);
  t.after(async () => {
    await spoke.close();
    await hub.close();
    unrelated.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.throws(() => parseDaemonConfig([], {
    ...options, fallbackHub: 'ws://example.com/ws/daemon',
  }), /fallback-hub/);
  const remote = await waitFor(() => hub.wsHub!.listConnectedSpokes().find(h => h.hostId === 'bbk'));
  assert.equal(remote.connection, 'tunnel');
  assert.match(wrongPeerHeaders, /x-mh-challenge/);
  assert.equal(wrongPeerHeaders.includes(common.token), false);
  assert.equal(receivedMessage, false);
  assert.equal((await fetch('http://' + tunnel + '/api/snapshot')).status, 403);
  for (const [path, code] of [['/ws/client', 403], ['/ws/daemon', 401]] as const) {
    const ws = new WebSocket('ws://' + tunnel + path);
    const [, res] = await once(ws, 'unexpected-response');
    res.resume();
    assert.equal(res.statusCode, code);
  }
  const bad = new WebSocket(options.fallbackHub, { headers: { 'X-MH-Challenge': 'a'.repeat(48) } });
  await once(bad, 'open');
  bad.send(JSON.stringify({ type: 'daemon_register', host: remote, sessions: [], proof: 'b'.repeat(64) }));
  assert.equal((await once(bad, 'close'))[0], 1008);
  assert.equal(hub.wsHub!.hasSpoke('bbk'), true);
});

test('execution claims are durable and never relaunch an interrupted job', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-claim-'));
  const dispatch = { id: 'job_retry', plan: { kind: 'train-smoke' as const, hostId: 'bbk', message: 'test' } };
  const old = new SqliteStore(dir);
  assert.equal(old.claimExecution({ ...dispatch, status: 'running' }), true);
  old.close();
  const store = new SqliteStore(dir);
  try {
    const runner = new JobRunner({
      hostId: 'bbk', name: 'bbk', mode: 'spoke', online: true, harnesses: [], jobs: ['train-smoke'],
      arch: 'x64', platform: 'win32', addresses: [], lastSeenAt: new Date().toISOString(),
    }, store, () => assert.fail('Duplicate dispatch must not launch a process'));
    assert.equal(runner.start(dispatch).status, 'interrupted');
    assert.throws(() => runner.start({ ...dispatch, plan: { ...dispatch.plan, hostId: 'other' } }));
    assert.throws(() => runner.start({ ...dispatch, plan: { ...dispatch.plan, message: 'changed' } }));
    await runner.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
