import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { ClientInboundFrame, ObservationState, ObservationTarget } from '@multiharness/protocol';
import { CodexAdapter } from '../../src/adapters/codex.js';
import { createDaemon } from '../../src/index.js';
import { observeProject } from '../../src/runtime/botObservation.js';
import { ObservationManager, observationTargetKey } from '../../src/runtime/observer.js';

const CANARY = 'MH_CANARY_THREAD_A_9917';

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val !== undefined && val !== false) return val;
    await delay(25);
  }
  throw new Error('Timed out in waitFor');
}

test('S05/B3/T8: late updates on switched generation, pause, and revokeTarget discard canary and never leak to Client 2, Thread B, Snapshot, SQLite, Bots, or model inputs', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s05-')));
  const repoDir = join(root, 'repo-s05');
  const dataDir = join(root, 'hub-data');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'SimTest'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'sim@example.com'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'app.txt'), 'clean\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir });

  // Part 1: ObservationManager lifecycle (generation switch, late arrival, pause reader close, revokeTarget)
  let readerACloseCount = 0;
  let readerBCloseCount = 0;
  const closedEvents: Array<{ clientId: string; subId: string; reason: string }> = [];
  const deltas: Array<{ clientId: string; subId: string; state: ObservationState }> = [];

  const observer = new ObservationManager({
    onDelta: (clientId, subId, state) => deltas.push({ clientId, subId, state }),
    onClosed: (clientId, subId, reason) => closedEvents.push({ clientId, subId, reason }),
  });
  t.after(() => observer.close());

  const targetA: ObservationTarget = {
    hostId: 'mac-sim',
    sourceKind: 'codex_desktop',
    harness: 'codex',
    cwd: repoDir,
    externalSessionId: 'ext-thread-A',
  };
  const targetB: ObservationTarget = {
    hostId: 'mac-sim',
    sourceKind: 'codex_desktop',
    harness: 'codex',
    cwd: repoDir,
    externalSessionId: 'ext-thread-B',
  };

  const stateA = await observer.subscribe(
    'client-1',
    targetA,
    {
      read: async () => ({
        messages: [{ messageId: 'a1', role: 'assistant', text: `Thread A secret: ${CANARY}` }],
      }),
      close: () => {
        readerACloseCount++;
      },
    },
    { subscriptionId: 'sub-client-1' },
  );
  assert.equal(stateA.messages[0].text.includes(CANARY), true);
  const oldGenA = observer.getStreamGeneration(targetA)!;
  assert.equal(oldGenA, 1);

  // Switch Client 1 (same subscriptionId) from Thread A to Thread B
  const stateB = await observer.subscribe(
    'client-1',
    targetB,
    {
      read: async () => ({
        messages: [{ messageId: 'b1', role: 'assistant', text: 'Thread B public summary' }],
      }),
      close: () => {
        readerBCloseCount++;
      },
    },
    { subscriptionId: 'sub-client-1' },
  );
  assert.equal(readerACloseCount, 1);
  assert.equal(JSON.stringify(stateB).includes(CANARY), false);

  // Late update for Thread A's old generation is discarded
  const lateOk = observer.applyUpdate(observationTargetKey(targetA), oldGenA, {
    messages: [{ messageId: 'a-late', role: 'assistant', text: `LATE_${CANARY}` }],
  });
  assert.equal(lateOk, false);
  assert.equal(JSON.stringify(observer.getSubscriptionState('sub-client-1')).includes(CANARY), false);

  // Pause closes reader when last subscriber pauses; resume re-reads; revokeTarget closes reader & purges
  await observer.pause('client-1', 'sub-client-1', true);
  assert.equal(readerBCloseCount, 1);
  await observer.pause('client-1', 'sub-client-1', false);
  await observer.revokeTarget(targetB);
  assert.equal(readerBCloseCount, 2);
  assert.equal(observer.getSubscriptionState('sub-client-1'), undefined);
  assert.ok(closedEvents.some((e) => e.subId === 'sub-client-1' && e.reason === 'revoked'));

  // Part 2: Real Hub + 2 WS clients + SQLite + Snapshot + Bots + model inputs isolation
  const peerBin = join(root, 'peer-s05.cjs');
  writeFileSync(
    peerBin,
    `#!/usr/bin/env node
    if (process.argv.includes('--version')) { console.log('dsh-sim 1.0.0'); process.exit(0); }
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } },
            _meta: { sessionRead: { supported: true } },
          },
        });
      } else if (method === 'session/list') {
        send({
          id,
          result: {
            sessions: [
              { sessionId: 'ext-thread-A', title: 'Thread A', cwd: params.cwd },
              { sessionId: 'ext-thread-B', title: 'Thread B', cwd: params.cwd },
              { sessionId: 'ext-thread-C', title: 'Thread C', cwd: params.cwd },
            ],
          },
        });
      } else if (method === '_session/read') {
        const text = params.sessionId === 'ext-thread-A'
          ? 'Secret content ' + ${JSON.stringify(CANARY)}
          : 'Public thread ' + params.sessionId;
        send({ id, result: { generation: 1, messages: [{ messageId: 'm1', role: 'assistant', text }] } });
      } else if (id !== undefined) {
        send({ id, result: {} });
      }
    });
    `,
    { mode: 0o755 },
  );

  const oldDshBin = process.env.DSH_BIN;
  const oldDshPatch = process.env.DSH_LOCAL_PATCH;
  const patchFile = join(root, 'dsh.yml');
  writeFileSync(
    patchFile,
    JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'local', model: 'sim' } },
      { id: 'llm-pi-ai', config: { providers: { local: { baseURL: 'http://127.0.0.1:18089/v1' } } } },
    ]),
  );
  const peerWrapper = process.platform === 'win32'
    ? (() => {
        const cmd = join(root, 'peer-s05.cmd');
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${peerBin}" %*\r\n`);
        return cmd;
      })()
    : peerBin;
  process.env.DSH_BIN = peerWrapper;
  process.env.DSH_LOCAL_PATCH = patchFile;

  const token = 's05-sim-' + 't'.repeat(24);
  const hub = await createDaemon(
    {
      mode: 'hub',
      port: 0,
      host: '127.0.0.1',
      dataDir,
      token,
      hostId: 'mac-sim',
      nativeRoot: root,
      nativeCwd: repoDir,
      features: { nativeObserve: true },
    },
    [],
  );

  const c1Frames: ClientInboundFrame[] = [];
  const c2Frames: ClientInboundFrame[] = [];
  const ws1 = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/client?token=${token}`);
  const ws2 = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/client?token=${token}`);

  ws1.on('message', (raw) => c1Frames.push(JSON.parse(raw.toString()) as ClientInboundFrame));
  ws2.on('message', (raw) => c2Frames.push(JSON.parse(raw.toString()) as ClientInboundFrame));

  t.after(async () => {
    ws1.terminate();
    ws2.terminate();
    await hub.close();
    if (oldDshBin === undefined) delete process.env.DSH_BIN;
    else process.env.DSH_BIN = oldDshBin;
    if (oldDshPatch === undefined) delete process.env.DSH_LOCAL_PATCH;
    else process.env.DSH_LOCAL_PATCH = oldDshPatch;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await waitFor(() => c1Frames.some((f) => f.type === 'snapshot'));
  await waitFor(() => c2Frames.some((f) => f.type === 'snapshot'));

  // Discover sessions in repoDir on mac-sim
  const listRes = await fetch(`http://127.0.0.1:${hub.port}/api/native`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostId: 'mac-sim', harness: 'deepseek', cwd: repoDir, action: 'list' }),
  });
  assert.equal(listRes.status, 200);

  // Client 1 subscribes to Thread A via ObservationManager wired to WsHub (simulating live_events with canary)
  const wsHubClients = c1Frames;
  assert.ok(wsHubClients.length >= 1);

  // Subscribe Client 1 via WS RPC to Thread A, then switch to Thread B
  ws1.send(JSON.stringify({
    type: 'rpc_request',
    requestId: 'sub-a',
    action: 'observe_subscribe',
    payload: {
      subscriptionId: 'ws-sub-1',
      target: { hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd: repoDir, externalSessionId: 'ext-thread-A' },
    },
  }));
  await waitFor(() => c1Frames.some((f) => f.type === 'rpc_response' && f.requestId === 'sub-a'));

  // Inject Thread A canary into Client 1's active Thread A stream
  const hubGenA = hub.observationManager.getStreamGeneration({
    hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd: repoDir, externalSessionId: 'ext-thread-A',
  });
  assert.ok(hubGenA !== undefined);
  hub.observationManager.applyUpdate(
    observationTargetKey({ hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd: repoDir, externalSessionId: 'ext-thread-A' }),
    hubGenA,
    { messages: [{ messageId: 'c-a', role: 'assistant', text: CANARY }] },
  );
  await waitFor(() => c1Frames.some((f) => f.type === 'observation_delta' && JSON.stringify(f).includes(CANARY)));

  // Switch Client 1 to Thread B
  ws1.send(JSON.stringify({
    type: 'rpc_request',
    requestId: 'sub-b',
    action: 'observe_subscribe',
    payload: {
      subscriptionId: 'ws-sub-1',
      target: { hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd: repoDir, externalSessionId: 'ext-thread-B' },
    },
  }));
  await waitFor(() => c1Frames.some((f) => f.type === 'rpc_response' && f.requestId === 'sub-b'));

  // Client 2 subscribes only to Thread C
  ws2.send(JSON.stringify({
    type: 'rpc_request',
    requestId: 'sub-c',
    action: 'observe_subscribe',
    payload: {
      subscriptionId: 'ws-sub-2',
      target: { hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd: repoDir, externalSessionId: 'ext-thread-C' },
    },
  }));
  await waitFor(() => c2Frames.some((f) => f.type === 'rpc_response' && f.requestId === 'sub-c'));

  // Late arrival on Thread A's old generation is dropped
  assert.equal(
    hub.observationManager.applyUpdate(
      observationTargetKey({ hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd: repoDir, externalSessionId: 'ext-thread-A' }),
      hubGenA,
      { messages: [{ messageId: 'late-c-a', role: 'assistant', text: `LATE_${CANARY}` }] },
    ),
    false,
  );

  // Revoke Thread A via HTTP API
  const revokeRes = await fetch(`http://127.0.0.1:${hub.port}/api/observe/revoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd: repoDir, externalSessionId: 'ext-thread-A',
    }),
  });
  assert.equal(revokeRes.status, 200);

  // Verify Client 2 frames NEVER contain the canary
  assert.equal(JSON.stringify(c2Frames).includes(CANARY), false);

  // Verify Thread B state NEVER contains the canary
  const subBState = hub.observationManager.getSubscriptionState('ws-sub-1');
  assert.equal(JSON.stringify(subBState).includes(CANARY), false);

  // Verify SystemSnapshot NEVER contains the canary
  const snapshot = await hub.getSnapshot();
  assert.equal(JSON.stringify(snapshot).includes(CANARY), false);

  // Verify SQLite DB tables (sessions, events, assistant_jobs, project_bots) NEVER contain the canary
  const rawDb = new DatabaseSync(join(dataDir, 'multiharness.db'), { readOnly: true });
  try {
    for (const table of ['sessions', 'events', 'assistant_jobs', 'project_bots']) {
      const rows = rawDb.prepare(`SELECT payload FROM ${table}`).all();
      assert.equal(JSON.stringify(rows).includes(CANARY), false, `Canary leaked into SQLite table ${table}`);
    }
  } finally {
    rawDb.close();
  }

  // Verify Bot observation and model input never see the canary
  const modelInputs: string[] = [];
  t.mock.method(CodexAdapter.prototype, 'runTurn', async (ctx: { prompt: string }) => {
    modelInputs.push(ctx.prompt);
    return { finalText: '[]', promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  });

  const botObs = await observeProject(
    [{ hostId: 'mac-sim', cwd: repoDir }],
    {
      hosts: snapshot.hosts,
      sessions: snapshot.sessions,
      project: async () => ({ git: true, root: repoDir, cwd: repoDir, branch: 'main', branches: [], worktrees: [{ path: repoDir, branch: 'main', commit: 'abc', dirty: false, locked: false, managed: false }] }),
      native: async () => ({ entries: [{ externalSessionId: 'ext-thread-A', title: 'Thread A', cwd: repoDir }] }),
      bridge: async () => ({ entries: [] }),
    },
    AbortSignal.timeout(3000),
  );
  assert.equal(JSON.stringify(botObs).includes(CANARY), false);
  assert.equal(modelInputs.some((p) => p.includes(CANARY)), false);
});
