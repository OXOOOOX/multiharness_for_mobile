import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ObservationState, ObservationTarget } from '@multiharness/protocol';
import { AcpClient } from '../../src/adapters/acpClient.js';
import { ObservationManager, observationTargetKey } from '../../src/runtime/observer.js';

test('S04/B3/T6/T8: locked Desktop observation preserves duplicate-text distinct-ID messages, revision updates, out-of-order rejection, gap/truncation, and statusOnly isolation without lock-stealing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mh-sim-s04-'));
  const calledMethods: string[] = [];
  const peerScript = join(root, 'locked-peer.cjs');

  // Fake Desktop-locked Codex-like ACP peer: read-only _session/read works while Desktop holds write lock;
  // session/load or session/prompt are forbidden and recorded if ever invoked.
  writeFileSync(
    peerScript,
    `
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
            agentCapabilities: { loadSession: true },
            _meta: { sessionRead: { supported: true } },
          },
        });
      } else if (method === '_session/read') {
        send({
          id,
          result: {
            cursorId: 'cur-1',
            generation: 1,
            ownership: 'native_client',
            messages: [
              { messageId: 'msg-1', revision: 1, role: 'user', text: 'check build logs' },
              { messageId: 'rep-1', revision: 1, role: 'assistant', text: 'First pass: 2 warnings' },
              { messageId: 'msg-2', revision: 1, role: 'user', text: 'check build logs' },
              { messageId: 'rep-2', revision: 1, role: 'assistant', text: 'Second pass: 0 errors' },
            ],
          },
        });
      } else if (method === 'session/load' || method === 'session/resume' || method === 'session/prompt') {
        send({ id, error: { code: -32000, message: 'LOCK_STEAL_FORBIDDEN', data: { reason: 'thread_active_writer' } } });
      } else if (id !== undefined) {
        send({ id, result: {} });
      }
    });
    `,
    { mode: 0o755 },
  );

  const acp = new AcpClient({
    bin: process.execPath,
    args: [peerScript],
    cwd: root,
    onUpdate: () => {},
    onPermission: async () => ({ decision: 'deny' }),
  });

  const deltas: ObservationState[] = [];
  let fakeNow = Date.parse('2026-12-13T02:00:00.000Z');
  const observer = new ObservationManager({
    now: () => fakeNow,
    onDelta: (_clientId, _subId, state) => deltas.push(state),
  });

  t.after(async () => {
    await observer.close();
    await acp.close();
    rmSync(root, { recursive: true, force: true });
  });

  await acp.initialize();

  const target: ObservationTarget = {
    hostId: 'mac-sim',
    sourceKind: 'codex_desktop',
    harness: 'codex',
    cwd: root,
    externalSessionId: 'ext-locked-1',
  };
  const targetKey = observationTargetKey(target);

  const initial = await observer.subscribe(
    'web-client-1',
    target,
    {
      read: async (cursorId) => {
        calledMethods.push('_session/read');
        return acp.request('_session/read', { sessionId: target.externalSessionId, cwd: root, cursorId });
      },
      close: () => {
        calledMethods.push('reader.close');
      },
    },
    { subscriptionId: 'sub-s04', mode: 'live_events', ownership: 'native_client' },
  );

  assert.equal(initial.ownership, 'native_client');
  assert.equal(initial.generation, 1);
  assert.equal(initial.messages.length, 4);
  assert.deepEqual(
    initial.messages.map((m) => ({ id: m.messageId, role: m.role, text: m.text })),
    [
      { id: 'msg-1', role: 'user', text: 'check build logs' },
      { id: 'rep-1', role: 'assistant', text: 'First pass: 2 warnings' },
      { id: 'msg-2', role: 'user', text: 'check build logs' },
      { id: 'rep-2', role: 'assistant', text: 'Second pass: 0 errors' },
    ],
  );

  // 1. Duplicate messageId + higher revision updates existing message in place; lower revision is ignored
  fakeNow += 1000;
  const rev2Applied = observer.applyUpdate(targetKey, 1, {
    cursorId: 'cur-2',
    messages: [{ messageId: 'rep-2', revision: 2, role: 'assistant', text: 'Second pass: revised final' }],
  });
  assert.equal(rev2Applied, true);

  const staleRevApplied = observer.applyUpdate(targetKey, 1, {
    cursorId: 'cur-2',
    messages: [{ messageId: 'rep-2', revision: 1, role: 'assistant', text: 'STALE_SHOULD_NOT_OVERWRITE' }],
  });
  assert.equal(staleRevApplied, true);

  let curState = observer.getSubscriptionState('sub-s04')!;
  assert.equal(curState.messages.length, 4);
  assert.equal(curState.messages[3].text, 'Second pass: revised final');
  assert.equal(curState.messages[3].revision, 2);

  // 2. Out-of-order stale generation update is rejected (returns false)
  const wrongGen = observer.applyUpdate(targetKey, 0, {
    messages: [{ messageId: 'msg-ooo', role: 'assistant', text: 'OUT_OF_ORDER_BODY' }],
  });
  assert.equal(wrongGen, false);
  curState = observer.getSubscriptionState('sub-s04')!;
  assert.equal(curState.messages.some((m) => m.messageId === 'msg-ooo'), false);

  // 3. statusOnly event updates metadata/timestamps WITHOUT overwriting or adding message bodies
  fakeNow += 1000;
  const statusOnlyApplied = observer.applyUpdate(targetKey, 1, {
    statusOnly: true,
    lastSourceWriteAt: '2026-12-13T02:00:02.000Z',
    messages: [{ messageId: 'fake-status-msg', role: 'assistant', text: 'STATUS_MUST_NOT_BECOME_MESSAGE' }],
  });
  assert.equal(statusOnlyApplied, true);
  curState = observer.getSubscriptionState('sub-s04')!;
  assert.equal(curState.lastSourceWriteAt, '2026-12-13T02:00:02.000Z');
  assert.equal(curState.messages.length, 4);
  assert.equal(curState.messages.some((m) => m.text === 'STATUS_MUST_NOT_BECOME_MESSAGE'), false);

  // 4. Cursor-expired / snapshot-truncated update surfaces truncated + gapReason clearly
  fakeNow += 1000;
  observer.applyUpdate(targetKey, 1, {
    cursorId: 'cur-reset-3',
    truncated: true,
    gapReason: 'cursor_expired: earlier messages truncated',
    messages: [{ messageId: 'msg-3', revision: 1, role: 'user', text: 'after gap' }],
  });
  curState = observer.getSubscriptionState('sub-s04')!;
  assert.equal(curState.truncated, true);
  assert.match(curState.gapReason ?? '', /cursor_expired/);
  assert.deepEqual(
    curState.messages.map((m) => [m.role, m.text]),
    [
      ['user', 'check build logs'],
      ['assistant', 'First pass: 2 warnings'],
      ['user', 'check build logs'],
      ['assistant', 'Second pass: revised final'],
      ['user', 'after gap'],
    ],
  );
  assert.deepEqual(calledMethods, ['_session/read']);
  assert.ok(deltas.length >= 3);
});
