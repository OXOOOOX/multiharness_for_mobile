import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AcpClient } from '../src/adapters/acpClient.js';

// A local stdio peer. The suite never invokes an installed agent or reads user sessions.
const peer = String.raw`
const lines = require('node:readline').createInterface({ input: process.stdin });
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const record = text => require('node:fs').appendFileSync('peer.log', text + '\n');
let pending;
lines.on('line', line => {
  const { id, method, params, result, error } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      send({ id, result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true }, _meta: { sessionRead: { supported: true } },
      } });
      break;
    case 'echo':
      setTimeout(() => send({ id, result: params.text }), params.wait);
      break;
    case 'session/load':
      send({ id, error: { code: -32600, message: 'Session in use', data: { reason: 'thread_active_writer' } } });
      break;
    case 'session/prompt': {
      const { sessionId, options, wrongSession, probe } = params;
      pending = id;
      if (probe) {
        send({ id: 'reverse', method: 'fs/read_text_file', params: { sessionId, path: '/unavailable' } });
        return;
      }
      send({ method: 'session/update', params: {
        sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } },
      } });
      send({ id: 'tool', method: 'session/request_permission', params: {
        sessionId: wrongSession ? 'unrelated' : sessionId, options,
        toolCall: { toolCallId: 'tc', title: '修改文件', rawInput: { path: 'demo.txt' },
          content: [{ type: 'diff', path: 'demo.txt', oldText: 'a', newText: 'b' }], ...params.tool },
      } });
      break;
    }
    case 'session/cancel': record('cancel ' + params.sessionId); break;
    case 'spawn': {
      const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
      send({ id, result: worker.pid });
      break;
    }
    case 'hang': break;
    case 'exit': process.exit(8);
    case 'malformed': process.stdout.write('private-fragment\n'); break;
    default:
      if (id === 'reverse') send({ id: pending, result: error.code });
      if (id === 'tool') {
        record(result.outcome.outcome);
        send({ id: pending, result: result.outcome });
      }
  }
});
`;

function harness(t: TestContext, opts: Partial<ConstructorParameters<typeof AcpClient>[0]> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'mh-acp-'));
  const client = new AcpClient({
    bin: process.execPath, args: ['-e', peer], cwd,
    onPermission: async () => ({ decision: 'deny' }),
    onUpdate: () => {},
    ...opts,
  });
  t.after(async () => {
    await client.close();
    rmSync(cwd, { force: true, recursive: true });
  });
  return { client, cwd };
}

const allow = { kind: 'allow_once', optionId: 'one-time', name: '仅本次' };
const deny = { kind: 'reject_once', optionId: 'decline' };
const always = { kind: 'allow_always', optionId: 'permanent' };
const turn = { sessionId: 'first', options: [always, deny, allow] };

test('ACP correlates replies, exposes extensions, preserves busy reason and refuses FS requests', async t => {
  let exits = 0;
  const { client } = harness(t, { onExit: () => exits++ });
  const init = await client.initialize();
  assert.equal(init._meta.sessionRead.supported, true);
  assert.equal(init.agentCapabilities.loadSession, true);
  const text = '多行\n& "custom input"';
  assert.deepEqual(await Promise.all([
    client.request('echo', { text, wait: 20 }), client.request('echo', { text: 'second', wait: 1 }),
  ]), [text, 'second']);
  await assert.rejects(client.request('session/load', {}), { reason: 'thread_active_writer', code: -32600 });
  assert.equal(await client.request('session/prompt', { ...turn, probe: true }), -32601);
  await Promise.all([client.close(), client.close()]);
  assert.equal(exits, 1);
  assert.equal(client.alive, false);
  await assert.rejects(client.request('echo', {}), /关闭/);
});

test('ACP awaits a matching approval, permits one use only, and fails closed on ambiguous or stale choices', async t => {
  const requests: string[] = [];
  const updates: string[] = [];
  let decision = 'approve_with_note';
  const { client } = harness(t, {
    onUpdate: (id, update) => updates.push(id + update.content.text),
    onPermission: async (id, req) => {
      requests.push(id);
      assert.equal(req.risk, 'high');
      assert.match(req.commandOrAction, /demo.txt/);
      assert.match(req.diffPreview ?? '', /oldText/);
      if (decision === 'error') throw new Error('expired');
      return { decision };
    },
  });
  await client.initialize();
  const invoke = (params: object = {}) => client.request('session/prompt', { ...turn, ...params });
  assert.deepEqual(await invoke(), { outcome: 'selected', optionId: 'one-time' });
  assert.deepEqual(updates, ['first你好']);
  decision = 'deny';
  assert.deepEqual(await invoke(), { outcome: 'selected', optionId: 'decline' });
  decision = 'error';
  assert.deepEqual(await invoke(), { outcome: 'cancelled' });
  decision = 'approve';
  assert.deepEqual(await invoke({ options: [always] }), { outcome: 'cancelled' });
  assert.deepEqual(await invoke({ wrongSession: true }), { outcome: 'cancelled' });
  assert.deepEqual(await invoke({ options: [allow, { ...always, optionId: allow.optionId }] }), { outcome: 'cancelled' });
  assert.deepEqual(requests, ['first', 'first', 'first']);
});

test('ACP shows complete approval details at the limits and cancels oversized operations', async t => {
  const title = '命令'.repeat(300);
  const rawInput = 'x'.repeat(16_383) + '尾';
  const content = [{ type: 'diff', path: 'demo.txt', newText: '' }];
  content[0].newText = 'y'.repeat(32_768 - JSON.stringify(content, null, 2).length);
  const shown: unknown[] = [];
  const approve = async (_id: string, req: unknown) => {
    shown.push(req);
    return { decision: 'approve' };
  };
  const { client } = harness(t, { onPermission: approve });
  await client.initialize();
  const tool = { title, rawInput, content };
  assert.deepEqual(await client.request('session/prompt', { ...turn, tool }), { outcome: 'selected', optionId: 'one-time' });
  assert.deepEqual(shown, [{
    title, description: '仅授权本次操作 · 仅本次', commandOrAction: rawInput,
    risk: 'high', diffPreview: JSON.stringify(content, null, 2),
  }]);

  for (const oversized of [
    { rawInput: rawInput + '!' },
    { rawInput: { command: rawInput } },
    { content: [{ ...content[0], newText: content[0].newText + '!' }] },
  ]) {
    const { client, cwd } = harness(t, { onPermission: approve });
    await client.initialize();
    await assert.rejects(client.request('session/prompt', { ...turn, tool: oversized }), /无法完整展示，已取消本次授权/);
    await client.close();
    assert.equal(readFileSync(join(cwd, 'peer.log'), 'utf8'), 'cancel first\ncancelled\n');
    assert.equal(shown.length, 1);
  }
});

test('ACP abort cancels an outstanding permission and never sends a delayed approval', async t => {
  let entered!: () => void;
  const requested = new Promise<void>(resolve => { entered = resolve; });
  let accept!: (result: { decision: string }) => void;
  const { client, cwd } = harness(t, {
    onPermission: () => new Promise(resolve => { accept = resolve; entered(); }),
  });
  await client.initialize();
  const controller = new AbortController();
  const response = client.request('session/prompt', turn, { signal: controller.signal });
  await requested;
  await assert.rejects(client.request('session/prompt', turn), /正在执行/);
  controller.abort();
  accept({ decision: 'approve' });
  await assert.rejects(response, { name: 'AbortError' });
  await client.close();
  assert.equal(readFileSync(join(cwd, 'peer.log'), 'utf8'), 'cancel first\ncancelled\n');
});

test('ACP timeout, malformed JSON and unexpected exit reject all pending calls', async t => {
  for (const [method, message] of [['hang', /超时/], ['malformed', /无效的 JSON/], ['exit', /已退出/]] as const) {
    const { client } = harness(t);
    await client.initialize();
    await Promise.all([
      assert.rejects(client.request('hang', {}), message),
      assert.rejects(client.request(method, {}, { timeoutMs: method === 'hang' ? 30 : 2000 }), message),
    ]);
    await client.close();
    assert.equal(client.alive, false);
  }
});

test('an unresponsive ACP adapter and its worker terminate after a deadline', async t => {
  const { client } = harness(t);
  await client.initialize();
  const pid = await client.request('spawn', {});
  assert.equal(typeof pid, 'number');
  await assert.rejects(client.request('hang', {}, { timeoutMs: 30 }), /超时/);
  await client.close();
  // The OS may take a moment to reap the orphaned worker after killing the group.
  for (let i = 0; i < 30; i++) {
    try { process.kill(pid, 0); }
    catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      return;
    }
    await delay(20);
  }
  assert.fail('The ACP worker survived its adapter');
});
