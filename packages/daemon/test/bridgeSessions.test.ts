import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { BridgeSessionsRequest, BridgeSessionsResponse, HostInfo } from '@multiharness/protocol';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { createDaemon } from '../src/index.js';
import { ApprovalGate } from '../src/runtime/approvalGate.js';
import { SessionManager } from '../src/runtime/sessionManager.js';
import { WorktreeManager } from '../src/runtime/worktreeManager.js';
import { SqliteStore } from '../src/store/sqliteStore.js';

async function fixture(t: TestContext) {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-sessions-')));
  const root = join(folder, 'root');
  const cwd = join(root, '工程 #1');
  const other = join(root, 'second');
  const outside = join(folder, 'root-other');
  const link = join(root, 'link');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(other);
  mkdirSync(outside);
  symlinkSync(outside, link, 'junction');
  const cursor = 'more+/=';
  const calls: string[] = [];
  const state = { indexError: 0, busy: false, promptSent: false };
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url!, 'http://localhost');
    const reply = (value: unknown, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    calls.push(request.method + ' ' + pathname);
    if (request.headers.authorization !== 'Basic ' + Buffer.from('harness:pw').toString('base64')) return reply({}, 401);
    if (pathname === '/v1/machine') return reply({ agents: [{ id: 'codex' }, { id: 'gemini' }] });
    const route = pathname.replace(/^\/v1\/agents\/(codex|gemini)/, '');
    const entry = { id: 's1', title: 'alpha', directory: cwd, time: { updated: 1700000000000 } };
    if (route === '/experimental/session' && !searchParams.has('directory')) {
      if (state.indexError) return reply({}, state.indexError);
      if (searchParams.get('cursor') === cursor) return reply([{ ...entry, directory: other }]);
      response.setHeader('x-next-cursor', cursor);
      return reply([cwd, cwd, outside, link, join(root, 'missing'), 'relative'].map(directory => ({ ...entry, directory })));
    }
    if (searchParams.get('directory') !== cwd) return reply({}, 400);
    if (route === '/experimental/session') {
      if (state.indexError) return reply({ error: 'private details' }, state.indexError);
      if (searchParams.get('cursor') === cursor) return reply([{ ...entry, id: 's2' }]);
      response.setHeader('x-next-cursor', cursor);
      return reply([entry, entry, { ...entry, id: 'foreign', directory: other }, { ...entry, id: '..' }, { id: 'no-dir' }]);
    }
    if (route === '/session') return reply([entry]);
    if (route === '/session/s1/message') {
      const message = (sessionID: string, role: string, text: string) => ({
        info: { id: text, sessionID, role }, parts: [
          { type: 'text', text }, { type: 'tool', text: 'tool input' },
          { type: 'text', sessionID: 'other', text: 'wrong part' },
        ],
      });
      return reply([
        message('s1', 'user', 'hello'), message('s1', 'assistant', 'world'),
        message('s1', 'system', 'hidden'), message('s2', 'assistant', 'foreign'),
        ...(state.promptSent ? [message('s1', 'assistant', 'new reply')] : []),
      ]);
    }
    if (route === '/session/status') return reply({ s1: { type: state.busy ? 'busy' : 'idle' } });
    if (route === '/permission') return reply([]);
    if (route === '/session/s1/prompt_async' && request.method === 'POST') {
      state.promptSent = true;
      return reply({});
    }
    return reply({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const gatewayUrl = 'http://127.0.0.1:' + address.port;
  const registry = new AdapterRegistry({ url: gatewayUrl, password: 'pw' });
  const store = new SqliteStore(folder);
  const gate = new ApprovalGate(store);
  const host: HostInfo = {
    hostId: 'mac', name: 'Mac', mode: 'hub', platform: process.platform, arch: process.arch,
    online: true, addresses: [], harnesses: [], nativeCwd: cwd, lastSeenAt: new Date().toISOString(),
  };
  const manager = new SessionManager(host.hostId, cwd, store, registry, gate, new WorktreeManager(folder), {}, host, root);
  t.after(async () => {
    await manager.shutdown();
    store.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  });
  const list: BridgeSessionsRequest = { hostId: host.hostId, action: 'list', remoteAgentId: 'codex', cwd };
  const open: BridgeSessionsRequest = { ...list, action: 'open', externalSessionId: 's1' };
  return { folder, root, cwd, other, outside, link, cursor, calls, state, gatewayUrl,
    manager, gate, store, bridge: manager.bridgeSessions!, list, open };
}

test('Gateway project hints never expose titles, allow opening an ID or restore transcripts globally', async t => {
  const { cwd, other, cursor, calls, state, bridge, list, open } = await fixture(t);
  const projects = { ...list, action: 'projects' as const };
  assert.deepEqual(await bridge.handle(projects), { projectDirs: [cwd], nextCursor: cursor });
  assert.deepEqual(await bridge.handle({ ...projects, cursor }), { projectDirs: [other], nextCursor: undefined });
  await assert.rejects(bridge.handle(open), /刷新/);
  state.indexError = 404;
  assert.deepEqual((await bridge.handle(projects)).projectDirs, []);
  assert.ok(calls.every(r => r.endsWith('/machine') || r.endsWith('/experimental/session')));
});

test('Gateway discovery is paginated, project-scoped and read-only until explicit open', async t => {
  const { cwd, other, link, outside, cursor, calls, store, bridge, list, open } = await fixture(t);
  await assert.rejects(bridge.handle({ ...list, hostId: 'other' }), /设备不匹配/);
  await assert.rejects(bridge.handle({ ...list, cwd: outside }), /根目录/);
  await assert.rejects(bridge.handle({ ...list, cwd: link }), /根目录/);
  await assert.rejects(bridge.handle({ ...list, remoteAgentId: '..' }), /Agent ID/);
  assert.deepEqual(calls, []);
  await assert.rejects(bridge.handle({ ...list, remoteAgentId: 'missing' }), /未连接/);
  await assert.rejects(bridge.handle(open), /刷新/);
  const first = await bridge.handle(list);
  assert.deepEqual(first.entries, [{ cwd, externalSessionId: 's1', title: 'alpha', updatedAt: '2023-11-14T22:13:20.000Z' }]);
  assert.equal(first.nextCursor, cursor);
  const next = await bridge.handle({ ...list, cursor });
  assert.equal(next.entries?.[0].externalSessionId, 's2');
  assert.equal(next.nextCursor, undefined);
  await assert.rejects(bridge.handle({ ...open, externalSessionId: 'foreign' }), /刷新/);
  await assert.rejects(bridge.handle({ ...open, cwd: other }), /刷新/);
  await assert.rejects(bridge.handle({ ...open, remoteAgentId: 'gemini' }), /刷新/);
  assert.equal(calls.some(req => req.endsWith('/message')), false);
  assert.deepEqual(store.listSessions(), []);

  const [a, b] = await Promise.all([bridge.handle(open), bridge.handle(open)]);
  assert.ok(a.session);
  const { sessionId } = a.session;
  assert.equal(b.session?.sessionId, sessionId);
  assert.equal((await bridge.handle(open)).session?.sessionId, sessionId);
  assert.equal(store.listSessions().length, 1);
  assert.equal(a.session.externalSessionId, 's1');
  assert.equal(a.session.remoteAgentId, 'codex');
  assert.equal(a.session.requireApprovalBeforeApply, true);
  assert.deepEqual(a.session.address, { sessionId, hostId: 'mac', harness: 'harness_remote' });
  assert.deepEqual(store.listSessionEvents(sessionId).map(e => e.type === 'chunk' && e.text), ['[Prompt] hello', 'world']);
  await assert.rejects(bridge.handle({ ...open, cwd: other }), /其他项目/);
  await bridge.handle({ ...list, remoteAgentId: 'gemini' });
  const gemini = await bridge.handle({ ...open, remoteAgentId: 'gemini' });
  assert.notEqual(gemini.session?.sessionId, sessionId);
  assert.ok(calls.every(req => req.startsWith('GET ')));
});

test('Gateway falls back only on unavailable metadata routes and hides raw gateway errors', async t => {
  const { state, bridge, list, calls } = await fixture(t);
  state.indexError = 403;
  await assert.rejects(bridge.handle(list), err => String(err).includes('403') && !String(err).includes('private'));
  assert.ok(!calls.includes('GET /v1/agents/codex/session'));
  state.indexError = 404;
  assert.equal((await bridge.handle(list)).entries?.[0].externalSessionId, 's1');
  assert.equal(calls.at(-1), 'GET /v1/agents/codex/session');
});

test('Opening never takes over a gateway turn and follow-up targets the approved idle session only', async t => {
  const { bridge, list, open, calls, state, manager, gate } = await fixture(t);
  await bridge.handle(list);
  const { session } = await bridge.handle(open);
  assert.ok(session);
  const { sessionId } = session;
  const pending: string[] = [];
  gate.onApprovalUpdate(approval => {
    if (approval.state === 'pending') pending.push(approval.id);
  });
  const submit = async (decision: 'approve' | 'deny') => {
    await manager.sendPrompt(sessionId, 'continue');
    assert.equal(manager.getSession(sessionId)?.status, 'awaiting_approval');
    assert.equal(state.promptSent, false);
    gate.resolve({ approvalId: pending.shift()!, decision });
    return await manager.waitForIdle(sessionId);
  };
  assert.equal((await submit('deny'))?.status, 'failed');
  state.busy = true;
  assert.equal((await submit('approve'))?.status, 'failed');
  assert.equal(state.promptSent, false);
  state.busy = false;
  const result = await submit('approve');
  assert.equal(result?.status, 'completed');
  assert.equal(result?.lastMessagePreview, 'new reply');
  assert.deepEqual(calls.filter(req => req.startsWith('POST')), ['POST /v1/agents/codex/session/s1/prompt_async']);
});

test('Paired gateway discovery and explicit history import stay on the selected spoke', async t => {
  const { folder, root, cwd, gatewayUrl, list, open } = await fixture(t);
  const token = 'test-local-bridge';
  const hub = await createDaemon({
    token, port: 0, host: '127.0.0.1', hostId: 'hub', mode: 'hub-only', dataDir: join(folder, 'hub'),
  });
  try {
    const spoke = await createDaemon({
      token, hostId: 'bbk', mode: 'spoke', dataDir: join(folder, 'spoke'), nativeRoot: root,
      hubUrl: `ws://127.0.0.1:${hub.port}/ws/daemon`, harnessRemoteUrl: gatewayUrl, harnessRemotePass: 'pw',
    });
    try {
      for (let n = 0; n < 100 && !hub.wsHub!.hasSpoke('bbk'); ++n) await delay(50);
      assert.ok(hub.wsHub!.hasSpoke('bbk'));
      const rpc = async (request: BridgeSessionsRequest) => {
        const response = await fetch(`http://127.0.0.1:${hub.port}/api/bridge-sessions`, {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...request, hostId: 'bbk' }),
        });
        assert.equal(response.status, 200);
        return await response.json() as BridgeSessionsResponse;
      };
      assert.deepEqual((await rpc({ ...list, action: 'projects' })).projectDirs, [cwd]);
      assert.equal((await rpc(list)).entries?.[0].externalSessionId, 's1');
      assert.deepEqual(hub.store.listSessions(), []);
      const { session } = await rpc(open);
      assert.ok(session);
      assert.equal(session.hostId, 'bbk');
      assert.deepEqual(hub.store.getSession(session.sessionId), spoke.store.getSession(session.sessionId));
      assert.equal(hub.store.listSessionEvents(session.sessionId).length, 2);
    } finally {
      await spoke.close();
    }
  } finally {
    await hub.close();
  }
});
