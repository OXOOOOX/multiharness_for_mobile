import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import {
  OrcaPluginWorker,
  OrcaSidebarPanel,
  createMockOrcaHost,
} from '../../../../apps/orca-plugin/src/index.js';
import { createDaemon } from '../../src/index.js';

async function issueSessionViaPairingCode(
  baseUrl: string,
  bootstrapHeader: Record<string, string>,
  kind: 'web_user' | 'orca_worker',
  scope?: { bindingId: string; hostId: string; cwd: string; allowDrafts: boolean },
) {
  const codeRes = await fetch(`${baseUrl}/api/auth/pairing-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bootstrapHeader },
    body: JSON.stringify(scope ? { kind, scope } : { kind }),
  });
  assert.equal(codeRes.status, 200);
  const codePayload = (await codeRes.json()) as { code: string; kind: string };
  assert.ok(codePayload.code);

  const exchangeRes = await fetch(`${baseUrl}/api/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: codePayload.code }),
  });
  assert.equal(exchangeRes.status, 200);
  const issued = (await exchangeRes.json()) as {
    token: string;
    info: { sessionId: string; kind: string; scope?: typeof scope };
  };
  return { code: codePayload.code, issued };
}

test('S09: Orca plugin worker, sidebar panel, host API fallback, draft handoff, and strict capability isolation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sim-s09-'));
  const hubDir = path.join(root, 'hub');
  const projectA = path.join(root, 'repo-alpha');
  const projectB = path.join(root, 'repo-beta');
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });

  const adminCred = ['sim', 's09', 'admin', 'cred'].join('-');
  const hub = await createDaemon({
    mode: 'hub',
    desktop: true,
    port: 0,
    host: '127.0.0.1',
    dataDir: hubDir,
    token: adminCred,
    hostId: 'mac-sim',
    hostName: 'Mac Sim',
    nativeRoot: root,
    nativeCwd: projectA,
    features: {
      orcaPlugin: true,
      orcaDrafts: true,
      desktopUserSession: true,
    },
  });

  t.after(async () => {
    await hub.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${hub.port}`;
  const bindingA = 'bind-alpha-01';
  const bindingB = 'bind-beta-02';

  // Seed project group, session, pending approval, and suggestion for projectA
  hub.store.editProjectGroup({
    action: 'save',
    name: 'Alpha Project',
    members: [{ hostId: 'mac-sim', cwd: projectA }],
  });
  hub.store.editSuggestion({
    action: 'save',
    item: {
      hostId: 'mac-sim',
      cwd: projectA,
      source: 'codex',
      text: 'Run targeted unit tests on Alpha',
    },
  });
  hub.store.upsertSession({
    sessionId: 'ses-alpha-1',
    hostId: 'mac-sim',
    harness: 'codex',
    title: 'Alpha Task',
    cwd: projectA,
    branchName: 'feat/orca',
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    address: { hostId: 'mac-sim', harness: 'codex', sessionId: 'ses-alpha-1' },
  });

  // 1. Issue web_user session and scoped orca_worker pairing code -> exchange
  const { code: webCode, issued: webSession } = await issueSessionViaPairingCode(
    baseUrl,
    { Authorization: `Bearer ${adminCred}` },
    'web_user',
  );
  assert.equal(webSession.info.kind, 'web_user');

  // Replay of pairing code MUST be rejected
  const replayRes = await fetch(`${baseUrl}/api/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: webCode }),
  });
  assert.equal(replayRes.status, 401);

  const webAuthHeader = { Authorization: `Bearer ${webSession.token}` };
  const { issued: workerSession } = await issueSessionViaPairingCode(
    baseUrl,
    webAuthHeader,
    'orca_worker',
    { bindingId: bindingA, hostId: 'mac-sim', cwd: projectA, allowDrafts: true },
  );
  assert.equal(workerSession.info.kind, 'orca_worker');

  // 2. Instantiate OrcaPluginWorker + OrcaSidebarPanel + createMockOrcaHost
  const host = createMockOrcaHost({
    apiVersion: '1.10.0',
    grantedPermissions: ['workspace:read', 'agent:read', 'history:read', 'workspace:write'],
    workspaces: [
      { id: 'ws-a', name: 'repo-alpha', cwd: projectA, branch: 'feat/orca', hostId: 'mac-sim' },
      { id: 'ws-b', name: 'repo-beta', cwd: projectB, branch: 'main', hostId: 'mac-sim' },
    ],
    activeWorkspaceId: 'ws-a',
    agents: [
      { id: 'oa-1', workspaceId: 'ws-a', name: 'Codex Local', status: 'running', agentType: 'codex' },
      { id: 'oa-2', workspaceId: 'ws-b', name: 'Beta Agent', status: 'idle', agentType: 'gemini' },
    ],
    sessions: [
      { id: 'os-1', workspaceId: 'ws-a', title: 'Alpha Orca Session', status: 'active' },
    ],
  });

  const worker = new OrcaPluginWorker({ hostApi: host, hubBaseUrl: baseUrl });
  worker.start();
  t.after(() => worker.stop());

  const panel = new OrcaSidebarPanel({
    workerRequest: req => worker.handlePanelRequest(req),
  });

  const pairRes = await panel.pair({
    bindingId: bindingA,
    workerToken: workerSession.token,
    hubBaseUrl: baseUrl,
    workspaceId: 'ws-a',
    cwd: projectA,
  });
  assert.equal(pairRes.ok, true);

  // v1.10.0 full capabilities
  host.clearCallLog();
  const modelV10 = await panel.refresh();
  assert.equal(modelV10.status, 'ready');
  assert.equal(modelV10.paired, true);
  assert.equal(modelV10.project?.name, 'Alpha Project');
  assert.equal(modelV10.inProgress.length, 1);
  assert.equal(modelV10.suggestions.length, 1);
  assert.equal(modelV10.draftComposer.enabled, true);
  assert.equal(modelV10.locate.available, true);
  assert.ok(host.getCallLog().some(c => c.method === 'agents.list' && c.allowed));
  assert.ok(host.getCallLog().some(c => c.method === 'agent.listSessions' && c.allowed));

  // v1.8.0 fallback: no workspace-scoped agents.list or listSessions, degraded mode with Web console notice
  host.setApiVersion('1.8.0');
  host.clearCallLog();
  const modelV8 = await panel.refresh();
  assert.equal(modelV8.status, 'degraded');
  assert.ok(modelV8.notices.some(n => n.includes('readContext-only') || n.includes('1.9.0')));
  assert.equal(host.getCallLog().some(c => c.method === 'agents.list'), false);
  assert.equal(host.getCallLog().some(c => c.method === 'agent.listSessions'), false);

  // Permission denial degradation: revoke workspace:write -> locate uses manual hint
  host.setApiVersion('1.10.0');
  host.revokePermission('workspace:write');
  const modelNoWrite = await panel.refresh();
  assert.equal(modelNoWrite.locate.available, false);
  const locateDenied = await panel.onLocateClick(projectA);
  assert.equal(locateDenied.ok, true);
  if (locateDenied.ok && locateDenied.action === 'locate_workspace') {
    assert.equal(locateDenied.data.located, false);
    assert.equal(locateDenied.data.reason, 'PERMISSION_DENIED');
    assert.ok(locateDenied.data.manualHint?.includes(projectA));
  }

  // Revoke agent:read -> degraded with missingRequiredPermissions notice
  host.revokePermission('agent:read');
  const modelNoAgent = await panel.refresh();
  assert.equal(modelNoAgent.status, 'degraded');
  assert.ok(modelNoAgent.notices.some(n => n.includes('agent:read')));
  host.grantPermission('agent:read');
  host.grantPermission('workspace:write');

  // 3. Draft creation -> webUrl MUST contain ONLY draftId (no prompt, no secret)
  const sensitivePrompt = 'Check private logic without leaking MY_SYNTH_MARKER_S09 in URL';
  const draftRes = await panel.submitDraft('Investigate Alpha', sensitivePrompt);
  assert.equal(draftRes.ok, true);
  if (draftRes.ok && draftRes.action === 'create_draft') {
    const parsedUrl = new URL(draftRes.data.webUrl);
    assert.equal(parsedUrl.searchParams.get('draftId'), draftRes.data.draftId);
    assert.deepEqual(Array.from(parsedUrl.searchParams.keys()), ['draftId']);
    assert.equal(draftRes.data.webUrl.includes('MY_SYNTH_MARKER_S09'), false);
    assert.equal(draftRes.data.webUrl.includes(workerSession.token), false);

    // Verify Hub stored the draft and web_user can read it
    const fetchedDraft = await fetch(`${baseUrl}/api/drafts/${draftRes.data.draftId}`, {
      headers: webAuthHeader,
    });
    assert.equal(fetchedDraft.status, 200);
    const draftJson = (await fetchedDraft.json()) as { draft: { prompt: string; bindingId: string } };
    assert.equal(draftJson.draft.prompt, sensitivePrompt);
    assert.equal(draftJson.draft.bindingId, bindingA);
  }

  // 4. Project switch clears worker state
  host.switchWorkspace('ws-b');
  assert.equal(worker.isPaired(), false);
  assert.equal(worker.getBindingId(), null);
  panel.onProjectChanged();
  const afterSwitch = await panel.refresh();
  assert.equal(afterSwitch.status, 'unpaired');
  assert.equal(afterSwitch.paired, false);
  assert.equal(afterSwitch.error?.code, 'UNPAIRED');

  // 5. Worker restart clears memory token and re-fetches minimal context once re-paired
  host.switchWorkspace('ws-a');
  const restartedWorker = new OrcaPluginWorker({ hostApi: host, hubBaseUrl: baseUrl });
  restartedWorker.start();
  t.after(() => restartedWorker.stop());
  assert.equal(restartedWorker.isPaired(), false);

  const unauthRestartCtx = await restartedWorker.handlePanelRequest({ action: 'get_context' });
  assert.equal(unauthRestartCtx.ok, false);
  if (!unauthRestartCtx.ok) assert.equal(unauthRestartCtx.error.code, 'UNPAIRED');

  const rePair = await restartedWorker.handlePanelRequest({
    action: 'set_pairing',
    bindingId: bindingA,
    workerToken: workerSession.token,
    hubBaseUrl: baseUrl,
    workspaceId: 'ws-a',
    cwd: projectA,
  });
  assert.equal(rePair.ok, true);
  const minimalCtx = await restartedWorker.handlePanelRequest({ action: 'get_context' });
  assert.equal(minimalCtx.ok, true);
  if (minimalCtx.ok && minimalCtx.action === 'get_context') {
    assert.equal(minimalCtx.data.context?.bindingId, bindingA);
    assert.equal(minimalCtx.data.context?.runningCount, 1);
    assert.equal('sessions' in (minimalCtx.data.context ?? {}), false);
  }

  // 6. Security assertions
  // 6a. Wrong Origin rejected (403)
  const wrongOriginRes = await fetch(`${baseUrl}/api/orca-plugin/v1/context`, {
    headers: {
      Authorization: `Bearer ${workerSession.token}`,
      Origin: 'https://evil.example',
    },
  });
  assert.equal(wrongOriginRes.status, 403);

  // 6b. Cross-project bindingId access rejected (403)
  const crossBindingRes = await fetch(
    `${baseUrl}/api/orca-plugin/v1/context?bindingId=${encodeURIComponent(bindingB)}`,
    { headers: { Authorization: `Bearer ${workerSession.token}` } },
  );
  assert.equal(crossBindingRes.status, 403);

  // 6c. Worker token attempting protected Hub APIs MUST be rejected
  const workerHeaders = { Authorization: `Bearer ${workerSession.token}` };
  for (const [method, endpoint, body] of [
    ['GET', '/api/snapshot', undefined],
    ['GET', '/api/approvals', undefined],
    ['GET', '/api/jobs', undefined],
    ['POST', '/api/auth/pairing-code', JSON.stringify({ kind: 'web_user' })],
  ] as const) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: {
        ...workerHeaders,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body,
    });
    assert.equal(res.status, 403, `Expected 403 for worker calling ${method} ${endpoint}`);
  }

  // 6d. Worker token attempting /ws/client MUST be rejected
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/client?token=${workerSession.token}`);
        ws.once('open', () => {
          ws.close();
          resolve();
        });
        ws.once('error', err => reject(err));
      }),
  );

  // 6e. Worker RPC rejects forbidden actions / paths locally
  const forbiddenRpc = await restartedWorker.handlePanelRequest({
    action: 'get_context',
    cwd: '/api/snapshot',
  });
  assert.equal(forbiddenRpc.ok, false);
  if (!forbiddenRpc.ok) assert.equal(forbiddenRpc.error.code, 'FORBIDDEN_ACTION');

  // 6f. Expired worker token rejected (401)
  const shortWorker = hub.authManager.issueWorkerToken(
    { bindingId: bindingA, hostId: 'mac-sim', cwd: projectA, allowDrafts: true },
    10,
  );
  await new Promise(r => setTimeout(r, 25));
  const expiredRes = await fetch(`${baseUrl}/api/orca-plugin/v1/context`, {
    headers: { Authorization: `Bearer ${shortWorker.token}` },
  });
  assert.equal(expiredRes.status, 401);

  // 7. Toggle orcaPlugin: false -> all orca_worker tokens immediately revoked, Hub runs independently
  const toggleRes = await fetch(`${baseUrl}/api/features`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webAuthHeader },
    body: JSON.stringify({ orcaPlugin: false }),
  });
  assert.equal(toggleRes.status, 200);
  const toggled = (await toggleRes.json()) as { features: { orcaPlugin: boolean } };
  assert.equal(toggled.features.orcaPlugin, false);

  const disabledWorkerRes = await fetch(`${baseUrl}/api/orca-plugin/v1/context`, {
    headers: workerHeaders,
  });
  assert.equal(disabledWorkerRes.status, 403);

  // Verify stored orca_worker sessions are marked revoked
  const sessionsAfterToggle = hub.store.listAuthSessions();
  const workerRecords = sessionsAfterToggle.filter(s => s.info.kind === 'orca_worker');
  assert.ok(workerRecords.length >= 1);
  assert.ok(workerRecords.every(s => Boolean(s.info.revokedAt)));

  // Re-enabling plugin must NOT resurrect old worker token
  await fetch(`${baseUrl}/api/features`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...webAuthHeader },
    body: JSON.stringify({ orcaPlugin: true }),
  });
  const reusedRevokedRes = await fetch(`${baseUrl}/api/orca-plugin/v1/context`, {
    headers: workerHeaders,
  });
  assert.equal(reusedRevokedRes.status, 401);

  // Hub continues operating independently for web_user
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const snapRes = await fetch(`${baseUrl}/api/snapshot`, { headers: webAuthHeader });
  assert.equal(snapRes.status, 200);
});
