import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostInfo } from '@multiharness/protocol';
import { DeepSeekAdapter } from '../src/adapters/deepseek.js';
import { parseAssistantPlan, runReadOnlyAgent } from '../src/runtime/assistant.js';

const bbk: HostInfo = {
  hostId: 'win-123', name: 'BBK', online: true, mode: 'spoke', jobs: ['train-smoke'],
  platform: 'win32', arch: 'x64', addresses: [], lastSeenAt: new Date().toISOString(),
  harnesses: [{
    kind: 'codex', displayName: 'Codex', available: true,
    capabilities: {
      interactiveApproval: false, streamingJson: true, worktreeSupport: true, resumeSession: true,
    },
  }],
};
const train = { kind: 'train-smoke', hostId: 'bbk', message: '训练一轮' };
const delegate = { kind: 'agent', hostId: bbk.hostId, message: '交给 Codex', harness: 'codex', prompt: '比较结果' };

test('assistant only dispatches registered capabilities to unambiguous online hosts', () => {
  const reply = { kind: 'reply', message: '需要选择设备。' };
  assert.deepEqual(parseAssistantPlan(JSON.stringify(reply), []), reply);
  assert.deepEqual(parseAssistantPlan(JSON.stringify(train), [bbk]), { ...train, hostId: bbk.hostId });
  assert.deepEqual(parseAssistantPlan(JSON.stringify(delegate), [bbk]), delegate);
  for (const hosts of [
    [], [{ ...bbk, online: false }], [{ ...bbk, jobs: [] }], [bbk, { ...bbk, hostId: 'other' }],
  ]) {
    assert.throws(() => parseAssistantPlan(JSON.stringify(train), hosts));
  }
  const badPlans = [
    { ...train, command: 'unregistered' }, { ...train, kind: 'shell' }, { ...train, hostId: 'other' },
    { ...delegate, harness: 'gemini' }, { ...delegate, prompt: '' }, { ...delegate, cwd: '/tmp' },
  ];
  for (const plan of badPlans) {
    assert.throws(() => parseAssistantPlan(JSON.stringify(plan), [bbk]));
  }
  assert.throws(() => parseAssistantPlan('Here is your request ' + JSON.stringify(train), [bbk]));
  const registeredGroups = [{ id: 'grp-1', name: 'Demo', members: [{ hostId: bbk.hostId, cwd: 'C:\\demo' }], revision: 1 }];
  assert.deepEqual(
    parseAssistantPlan(JSON.stringify({ ...delegate, mode: 'native', projectGroupId: 'grp-1' }), [
      { ...bbk, harnesses: [{ ...bbk.harnesses[0], acp: true }] },
    ], registeredGroups),
    { ...delegate, mode: 'native', projectGroupId: 'grp-1' },
  );
  assert.throws(() =>
    parseAssistantPlan(JSON.stringify({ ...delegate, mode: 'native', projectGroupId: 'grp-unknown' }), [
      { ...bbk, harnesses: [{ ...bbk.harnesses[0], acp: true }] },
    ], registeredGroups),
  );
});

test('a cancelled read-only request cannot start the CLI', async () => {
  await assert.rejects(runReadOnlyAgent({
    goal: 'test', assistant: 'codex', signal: AbortSignal.abort(),
  }), { name: 'AbortError' });
});

test('DSH native text chunks, terminal errors and tools reflect the headless JSON schema', () => {
  const dsh = new DeepSeekAdapter();
  const parse = (event: object) => dsh.parseOutputLine(JSON.stringify(event));
  assert.deepEqual(parse({ type: 'text', text: '部分' }), [{ type: 'chunk', role: 'assistant', text: '部分' }]);
  assert.deepEqual(parse({ type: 'final', text: '完整', reason: { kind: 'completed' } }), []);
  assert.deepEqual(parse({ type: 'final', reason: { kind: 'error', error: { message: 'offline' } } }),
    [{ type: 'error', message: 'offline' }]);
  assert.deepEqual(parse({ type: 'tool_result', tool: 'bash', callId: 'id', status: 'error', result: 'failed' }),
    [{ type: 'tool_result', toolName: 'bash', callId: 'id', ok: false, outputPreview: 'failed' }]);
});
