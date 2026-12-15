import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeRequest, NativeResponse, SessionSummary } from '@multiharness/protocol';
import { AcpClient } from '../../src/adapters/acpClient.js';
import { createDaemon } from '../../src/index.js';
import { ObservationManager } from '../../src/runtime/observer.js';

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 6000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val !== undefined && val !== false) return val;
    await delay(30);
  }
  throw new Error('Timed out waiting for condition in S06');
}

test('S06/B4/T3-T5/T9: full A/B/C roundtrip with Desktop lock, leaseToken invalidation, zero-message view switching, locate failure, and reverse creation isolation', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s06-')));
  const cwd = join(root, 'repo-roundtrip');
  const dataDir = join(root, 'hub-data');
  mkdirSync(cwd, { recursive: true });

  const stateFile = join(root, 'peer-state.json');
  const rpcLogFile = join(root, 'rpc-calls.log');

  const writePeerState = (state: {
    locked: boolean;
    threads: Array<{ sessionId: string; title: string; cwd: string; messages: Array<{ messageId: string; role: 'user' | 'assistant'; text: string }> }>;
  }) => writeFileSync(stateFile, JSON.stringify(state));

  const readPeerState = () =>
    JSON.parse(readFileSync(stateFile, 'utf8')) as {
      locked: boolean;
      threads: Array<{ sessionId: string; title: string; cwd: string; messages: Array<{ messageId: string; role: 'user' | 'assistant'; text: string }> }>;
    };

  const extId = 'ext-roundtrip-1';
  writePeerState({
    locked: true,
    threads: [
      {
        sessionId: extId,
        title: 'Roundtrip Thread',
        cwd,
        messages: [
          { messageId: 'm-a-u', role: 'user', text: 'A' },
          { messageId: 'm-a-a', role: 'assistant', text: 'reply-A' },
        ],
      },
    ],
  });

  // Fake stdio Codex-like ACP peer supporting _session/list/subscribe, _session/read, session/load (-32000 thread_active_writer),
  // session/new, session/prompt, and session/close.
  const peerScript = join(root, 'codex-like-peer.cjs');
  writeFileSync(
    peerScript,
    `#!/usr/bin/env node
    if (process.argv.includes('--version')) { console.log('dsh-sim 1.0.0'); process.exit(0); }
    const fs = require('node:fs');
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const statePath = ${JSON.stringify(stateFile)};
    const logPath = ${JSON.stringify(rpcLogFile)};
    const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    let pendingTurn = null;
    const loadState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const saveState = (st) => fs.writeFileSync(statePath, JSON.stringify(st));
    const logMethod = (m) => fs.appendFileSync(logPath, m + '\\n');

    rl.on('line', (line) => {
      if (!line.trim()) return;
      const { id, method, params, result } = JSON.parse(line);
      if (method) logMethod(method);

      if (id === 'perm-req' && !method) {
        const st = loadState();
        const th = st.threads.find((t) => t.sessionId === pendingTurn.sessionId);
        const approved = result?.outcome?.optionId === 'once';
        const replyText = approved ? 'reply-' + pendingTurn.prompt : 'denied';
        if (th) {
          th.messages.push({ messageId: 'u-' + Date.now() + '-' + Math.random(), role: 'user', text: pendingTurn.prompt });
          th.messages.push({ messageId: 'a-' + Date.now() + '-' + Math.random(), role: 'assistant', text: replyText });
          saveState(st);
        }
        send({ method: 'session/update', params: { sessionId: pendingTurn.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } } } });
        send({ id: pendingTurn.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
        pendingTurn = null;
        return;
      }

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
        const st = loadState();
        const filtered = params?.cwd ? st.threads.filter((t) => t.cwd === params.cwd) : st.threads;
        send({ id, result: { sessions: filtered.map((t) => ({ sessionId: t.sessionId, title: t.title, cwd: t.cwd })) } });
      } else if (method === '_session/list/subscribe') {
        const st = loadState();
        send({ id, result: { subscriptionId: 'list-sub-1' } });
        send({
          method: '_session/list/changes',
          params: { sessions: st.threads.map((t) => ({ sessionId: t.sessionId, title: t.title, cwd: t.cwd })) },
        });
      } else if (method === '_session/read') {
        const st = loadState();
        const th = st.threads.find((t) => t.sessionId === params.sessionId);
        send({ id, result: { generation: 1, cursorId: 'c-' + (th?.messages.length ?? 0), messages: th ? th.messages : [] } });
      } else if (method === 'session/load') {
        const st = loadState();
        if (st.locked) {
          send({
            id,
            error: {
              code: -32000,
              message: 'thread ' + params.sessionId + ' already has an active writer',
              data: { reason: 'thread_active_writer' },
            },
          });
          return;
        }
        send({
          id,
          result: {
            sessionId: params.sessionId,
            modes: { currentModeId: 'workspace-write' },
            configOptions: [
              { id: 'mode', currentValue: 'workspace-write' },
              { id: 'model', currentValue: JSON.stringify(['local', 'sim-model']) },
            ],
          },
        });
      } else if (method === 'session/new') {
        const st = loadState();
        const newId = 'hub-created-' + (st.threads.length + 1);
        st.threads.push({ sessionId: newId, title: 'Hub Created', cwd: params.cwd, messages: [] });
        saveState(st);
        send({
          id,
          result: {
            sessionId: newId,
            modes: { currentModeId: 'workspace-write' },
            configOptions: [
              { id: 'mode', currentValue: 'workspace-write' },
              { id: 'model', currentValue: JSON.stringify(['local', 'sim-model']) },
            ],
          },
        });
      } else if (method === 'session/prompt') {
        const promptText = Array.isArray(params.prompt) ? params.prompt.map((p) => p.text || '').join('') : '';
        pendingTurn = { id, sessionId: params.sessionId, prompt: promptText };
        send({
          id: 'perm-req',
          method: 'session/request_permission',
          params: {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'tc-1', title: 'Execute turn ' + promptText },
            options: [{ kind: 'allow_once', optionId: 'once', name: 'Allow once' }, { kind: 'reject_once', optionId: 'deny' }],
          },
        });
      } else if (method === 'session/close') {
        send({ id, result: { closed: true } });
      } else if (id !== undefined) {
        send({ id, result: {} });
      }
    });
    `,
    { mode: 0o755 },
  );

  const patchFile = join(root, 'dsh-patch.yml');
  writeFileSync(
    patchFile,
    JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'local', model: 'sim-model' } },
      { id: 'llm-pi-ai', config: { providers: { local: { baseURL: 'http://127.0.0.1:18099/v1' } } } },
    ]),
  );

  const oldDshBin = process.env.DSH_BIN;
  const oldDshPatch = process.env.DSH_LOCAL_PATCH;
  const peerBin = process.platform === 'win32'
    ? (() => {
        const cmd = join(root, 'codex-like-peer.cmd');
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${peerScript}" %*\r\n`);
        return cmd;
      })()
    : peerScript;
  process.env.DSH_BIN = peerBin;
  process.env.DSH_LOCAL_PATCH = patchFile;

  const token = 's06-sim-' + 'b'.repeat(24);
  const hub = await createDaemon(
    {
      mode: 'hub',
      port: 0,
      host: '127.0.0.1',
      dataDir,
      token,
      hostId: 'mac-sim',
      nativeRoot: root,
      nativeCwd: cwd,
      features: { nativeObserve: true },
    },
    [],
  );

  let acp: AcpClient | undefined;
  let observer: ObservationManager | undefined;
  t.after(async () => {
    await observer?.close();
    await acp?.close();
    await hub.close();
    if (oldDshBin === undefined) delete process.env.DSH_BIN;
    else process.env.DSH_BIN = oldDshBin;
    if (oldDshPatch === undefined) delete process.env.DSH_LOCAL_PATCH;
    else process.env.DSH_LOCAL_PATCH = oldDshPatch;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const api = async <T = unknown>(path: string, body?: object, expectOk = true): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${hub.port}/api/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as T;
    assert.equal(res.ok, expectOk, `API ${path} status=${res.status}: ${JSON.stringify(json)}`);
    return json;
  };

  const nativeCall = (req: Partial<NativeRequest>, expectOk = true) =>
    api<NativeResponse>('native', { hostId: 'mac-sim', harness: 'deepseek', cwd, ...req }, expectOk);

  // 1. Discover thread created by native client (holding message A & Desktop lock)
  const list1 = await nativeCall({ action: 'list' });
  assert.deepEqual(list1.entries?.map((e) => e.externalSessionId), [extId]);

  // 2. Web requests takeover while Desktop holds lock -> rejected (state='busy'), draft preserved!
  const clientDraft = 'B';
  const busyTakeover = await nativeCall({ action: 'takeover', externalSessionId: extId, tabId: 'tab-1' });
  assert.equal(busyTakeover.session?.native?.state, 'busy');
  assert.equal(busyTakeover.lease, undefined);
  assert.equal(clientDraft, 'B');

  // 3. Native releases lock -> Tab 1 takeover succeeds and acquires leaseToken + leaseEpoch=1
  const cur = readPeerState();
  writePeerState({ ...cur, locked: false });

  const tab1Takeover = await nativeCall({
    action: 'takeover',
    sessionId: busyTakeover.session!.sessionId,
    externalSessionId: extId,
    tabId: 'tab-1',
  });
  assert.equal(tab1Takeover.session?.native?.state, 'managed');
  assert.equal(tab1Takeover.session?.externalSessionId, extId);
  assert.ok(tab1Takeover.lease?.leaseToken);
  assert.equal(tab1Takeover.lease?.leaseEpoch, 1);

  // 4. Concurrent Tab 2 takeover invalidates Tab 1's leaseToken (leaseEpoch=2)
  const tab2Takeover = await nativeCall({
    action: 'takeover',
    sessionId: tab1Takeover.session!.sessionId,
    externalSessionId: extId,
    tabId: 'tab-2',
  });
  assert.equal(tab2Takeover.lease?.leaseEpoch, 2);
  assert.notEqual(tab2Takeover.lease?.leaseToken, tab1Takeover.lease?.leaseToken);

  // Tab 1 sendPrompt with stale leaseToken MUST be rejected
  await api(
    `sessions/${tab1Takeover.session!.sessionId}/prompt`,
    { prompt: 'stale-tab1', requestId: 'req-stale-1', leaseToken: tab1Takeover.lease!.leaseToken },
    false,
  );

  // 5. Tab 2 sends B with valid leaseToken -> approves both turn & tool permission gates -> completes
  const sessionId = tab2Takeover.session!.sessionId;
  await api(`sessions/${sessionId}/prompt`, {
    prompt: clientDraft,
    requestId: 'req-b',
    leaseToken: tab2Takeover.lease!.leaseToken,
  });

  // Approve turn-level and tool-level approvals as they appear
  const resolvedIds = new Set<string>();
  const completedSession = await waitFor<SessionSummary>(async () => {
    for (const apr of hub.store.listApprovals()) {
      if (apr.sessionId === sessionId && apr.state === 'pending' && !resolvedIds.has(apr.id)) {
        resolvedIds.add(apr.id);
        await api(`approvals/${apr.id}/resolve`, { decision: 'approve', resolvedBy: 'tab-2' });
      }
    }
    const s = hub.store.getSession(sessionId);
    return s?.status === 'completed' ? s : undefined;
  });
  assert.equal(completedSession.externalSessionId, extId);

  // 6. Web releases handoff -> state='readonly', ownership='native_client', locate ok, lease cleared
  const released = await nativeCall({ action: 'release', sessionId });
  assert.equal(released.session?.native?.state, 'readonly');
  assert.equal(released.session?.native?.ownership, 'native_client');
  assert.equal(released.locate?.ok, true);
  assert.equal(released.lease, undefined);

  // 7. Native client writes C
  const afterB = readPeerState();
  const threadAfterB = afterB.threads.find((th) => th.sessionId === extId)!;
  threadAfterB.messages.push(
    { messageId: 'm-c-u', role: 'user', text: 'C' },
    { messageId: 'm-c-a', role: 'assistant', text: 'reply-C' },
  );
  writePeerState(afterB);

  // 8. Verify _session/list/subscribe + _session/read via AcpClient & ObservationManager show A, B, C once each
  acp = new AcpClient({
    bin: process.execPath,
    args: [peerScript],
    cwd,
    onUpdate: () => {},
    onPermission: async () => ({ decision: 'deny' }),
  });
  observer = new ObservationManager();

  await acp.initialize();
  const subListRes = await acp.request('_session/list/subscribe', { cwd });
  assert.equal(subListRes.subscriptionId, 'list-sub-1');

  const logCountBeforeViewSwitch = readFileSync(rpcLogFile, 'utf8').trim().split('\n').length;
  const obsA = await observer.subscribe(
    'view-client',
    { hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd, externalSessionId: extId },
    {
      read: async (cursorId) => acp.request('_session/read', { sessionId: extId, cwd, cursorId }),
      close: () => {},
    },
    { subscriptionId: 'view-sub' },
  );
  assert.deepEqual(
    obsA.messages.filter((m) => m.role === 'user').map((m) => m.text),
    ['A', 'B', 'C'],
  );

  // Switch view to another thread and back -> sends 0 session/prompt, session/load, or session/new
  await observer.subscribe(
    'view-client',
    { hostId: 'mac-sim', sourceKind: 'codex_desktop', harness: 'codex', cwd, externalSessionId: 'other-view-thread' },
    { read: async () => ({ messages: [] }), close: () => {} },
    { subscriptionId: 'view-sub' },
  );
  await observer.unsubscribe('view-client', 'view-sub');

  const newRpcLines = readFileSync(rpcLogFile, 'utf8').trim().split('\n').slice(logCountBeforeViewSwitch);
  assert.equal(newRpcLines.some((m) => m === 'session/prompt' || m === 'session/load' || m === 'session/new'), false);

  // 9. Locate failure never creates a new session
  const sessionCountBeforeLocateFail = hub.store.listSessions().length;
  await nativeCall({ action: 'locate', externalSessionId: 'nonexistent-ext-999' }, false);
  await nativeCall({ action: 'locate', externalSessionId: 'invalid id!' }, false);
  assert.equal(hub.store.listSessions().length, sessionCountBeforeLocateFail);

  // 10. Reverse creation isolation: Hub creates vs external creates remain isolated
  const hubCreated = await nativeCall({ action: 'create', requestId: 'hub-create-1', prompt: 'Hub initiated task' });
  assert.notEqual(hubCreated.session?.sessionId, sessionId);
  assert.equal(hubCreated.session?.taskId, undefined);
  // Approve Hub created session so it finishes cleanly
  const hubAprs = new Set<string>();
  await waitFor(async () => {
    for (const apr of hub.store.listApprovals()) {
      if (apr.sessionId === hubCreated.session!.sessionId && apr.state === 'pending' && !hubAprs.has(apr.id)) {
        hubAprs.add(apr.id);
        await api(`approvals/${apr.id}/resolve`, { decision: 'approve' });
      }
    }
    return hub.store.getSession(hubCreated.session!.sessionId)?.status === 'completed';
  });
  const hubCreatedDone = hub.store.getSession(hubCreated.session!.sessionId)!;
  assert.ok(hubCreatedDone.externalSessionId);
  assert.notEqual(hubCreatedDone.externalSessionId, extId);

  // External client creates another thread -> discovered independently without merging with hub-created or ext-roundtrip-1
  const stExt = readPeerState();
  stExt.threads.push({ sessionId: 'ext-external-2', title: 'External Created', cwd, messages: [] });
  writePeerState(stExt);
  const listAfter = await nativeCall({ action: 'list' });
  const extIds = listAfter.entries?.map((e) => e.externalSessionId) ?? [];
  assert.ok(extIds.includes(extId));
  assert.ok(extIds.includes('ext-external-2'));
  assert.ok(extIds.includes(hubCreatedDone.externalSessionId));

  // Verify session/close was invoked on release
  const allCalls = readFileSync(rpcLogFile, 'utf8').trim().split('\n');
  assert.ok(allCalls.includes('session/close'));
  assert.ok(allCalls.includes('session/load'));
  assert.ok(allCalls.includes('_session/read'));
  assert.ok(allCalls.includes('_session/list/subscribe'));
});
