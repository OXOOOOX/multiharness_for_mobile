import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import type { SystemSnapshot } from '@multiharness/protocol';
import { createDaemon } from '../../src/index.js';

const execFileAsync = promisify(execFile);

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function initRepo(repoDir: string, initialFile: string): Promise<void> {
  fs.mkdirSync(repoDir, { recursive: true });
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'sim@example.local'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Sim User'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, initialFile), 'line1\n', 'utf8');
  await execFileAsync('git', ['add', initialFile], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

async function connectWsAndGetSnapshot(
  url: string,
  headers?: Record<string, string>,
): Promise<{ ws: WebSocket; snapshot: SystemSnapshot }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('WS snapshot timeout'));
    }, 6000);
    ws.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as { type: string; snapshot?: SystemSnapshot };
      if (frame.type === 'snapshot' && frame.snapshot) {
        clearTimeout(timer);
        resolve({ ws, snapshot: frame.snapshot });
      }
    });
  });
}

test('S13: built PWA serving, multi-project state, suggestions, approvals, Git diff, WS reconnect, and feature rollback DB compatibility', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sim-s13-'));
  const oldCodexBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = process.execPath;
  const hubDir = path.join(root, 'mac-hub');
  const projA = path.join(root, 'proj-a');
  const projB = path.join(root, 'proj-b');
  await initRepo(projA, 'app.ts');
  await initRepo(projB, 'lib.ts');

  const pwaDistDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../../apps/mobile-pwa/dist',
  );
  assert.ok(fs.existsSync(path.join(pwaDistDir, 'index.html')), 'apps/mobile-pwa/dist/index.html must be built');

  const cred = ['sim', 's13', 'web', 'cred'].join('-');
  let hub = await createDaemon(
    {
      mode: 'hub',
      port: 0,
      host: '127.0.0.1',
      dataDir: hubDir,
      pwaDir: pwaDistDir,
      token: cred,
      hostId: 'mac-sim',
      hostName: 'Mac Sim',
      nativeRoot: root,
      nativeCwd: projA,
      features: {
        orcaReadOnly: true,
        nativeObserve: true,
        orcaPlugin: true,
        orcaDrafts: true,
        desktopUserSession: false,
      },
    },
    [],
    async ({ goal }) => ({ kind: 'reply', message: `planned:${goal}` }),
  );

  let activeWs: WebSocket | null = null;
  t.after(async () => {
    activeWs?.close();
    await hub.close();
    if (oldCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = oldCodexBin;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${hub.port}`;
  // orcaPlugin: true enables desktopUserSession initially, so bootstrap a web_user session
  const codeRes = await fetch(`${baseUrl}/api/auth/pairing-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred}` },
    body: JSON.stringify({ kind: 'web_user' }),
  });
  assert.equal(codeRes.status, 200);
  const { code } = (await codeRes.json()) as { code: string };
  const exchangeRes = await fetch(`${baseUrl}/api/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(exchangeRes.status, 200);
  const { token: webUserCred } = (await exchangeRes.json()) as { token: string };

  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${webUserCred}`,
  };

  // 1. Serving built apps/mobile-pwa static assets
  const indexRes = await fetch(`${baseUrl}/`);
  assert.equal(indexRes.status, 200);
  assert.ok(indexRes.headers.get('content-type')?.includes('text/html'));
  const html = await indexRes.text();
  assert.equal(html.includes('尚未构建 Mobile PWA'), false);
  assert.ok(html.includes('<div id="root"') || html.includes('MultiHarness'));

  const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);

  // 2. Multi-project switching & Git diff
  const savedGroupIds: string[] = [];
  for (const [name, cwd] of [
    ['Project A', projA],
    ['Project B', projB],
  ] as const) {
    const grpRes = await fetch(`${baseUrl}/api/project-groups`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        action: 'save',
        name,
        members: [{ hostId: 'mac-sim', cwd }],
      }),
    });
    assert.equal(grpRes.status, 200);
    const grpJson = (await grpRes.json()) as { saved?: { id: string } };
    if (grpJson.saved?.id) savedGroupIds.push(grpJson.saved.id);
  }

  const inspectA = await fetch(`${baseUrl}/api/project`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ hostId: 'mac-sim', cwd: projA, action: 'inspect' }),
  });
  assert.equal(inspectA.status, 200);
  const inspectAJson = (await inspectA.json()) as { git: boolean; cwd: string };
  assert.equal(inspectAJson.git, true);

  const inspectB = await fetch(`${baseUrl}/api/project`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ hostId: 'mac-sim', cwd: projB, action: 'inspect' }),
  });
  assert.equal(inspectB.status, 200);
  const inspectBJson = (await inspectB.json()) as { git: boolean; cwd: string };
  assert.equal(inspectBJson.git, true);
  assert.notEqual(inspectAJson.cwd, inspectBJson.cwd);

  // Modify app.ts in projA and fetch Git diff
  fs.writeFileSync(path.join(projA, 'app.ts'), 'line1\nline2_changed\n', 'utf8');
  const diffRes = await fetch(`${baseUrl}/api/project`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ hostId: 'mac-sim', cwd: projA, action: 'diff' }),
  });
  assert.equal(diffRes.status, 200);
  const diffJson = (await diffRes.json()) as { diff?: string };
  assert.ok(diffJson.diff?.includes('+line2_changed'));

  // 3. Saved suggestions / bookmarks scoped per project
  const addSugA = await fetch(`${baseUrl}/api/saved-suggestions`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      action: 'save',
      item: {
        hostId: 'mac-sim',
        cwd: projA,
        source: 'codex',
        text: 'Check projA diff',
      },
    }),
  });
  assert.equal(addSugA.status, 200);

  const addSugB = await fetch(`${baseUrl}/api/saved-suggestions`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      action: 'save',
      item: {
        hostId: 'mac-sim',
        cwd: projB,
        source: 'gemini',
        text: 'Review projB API',
      },
    }),
  });
  assert.equal(addSugB.status, 200);

  // 4. Approvals & sessions
  const createSessRes = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      hostId: 'mac-sim',
      harness: 'codex',
      cwd: projA,
      prompt: 'Inspect Project A safely',
      requireApprovalBeforeApply: true,
    }),
  });
  assert.equal(createSessRes.status, 201);
  const createdSession = ((await createSessRes.json()) as { session: { sessionId: string } }).session;

  const listAprRes = await fetch(`${baseUrl}/api/approvals`, { headers: authHeaders });
  assert.equal(listAprRes.status, 200);
  const { approvals } = (await listAprRes.json()) as {
    approvals: Array<{ id: string; sessionId: string; state: string }>;
  };
  const pendingApr = approvals.find(a => a.sessionId === createdSession.sessionId && a.state === 'pending');
  assert.ok(pendingApr);

  const resolveRes = await fetch(`${baseUrl}/api/approvals/${pendingApr.id}/resolve`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(resolveRes.status, 200);

  // 5. Jobs / task details
  const jobRes = await fetch(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      requestId: 'job-s13-1',
      goal: 'Summarize project status',
      assistant: 'codex',
      cwd: projA,
    }),
  });
  assert.equal(jobRes.status, 202);
  const { job } = (await jobRes.json()) as { job: { id: string } };
  await waitFor(async () => {
    const r = await fetch(`${baseUrl}/api/jobs/${job.id}`, { headers: authHeaders });
    const j = (await r.json()) as { job: { status: string } };
    return j.job.status === 'completed';
  });

  // 6. WS disconnect / reconnect state sync
  const ws1 = await connectWsAndGetSnapshot(
    `ws://127.0.0.1:${hub.port}/ws/client?token=${cred}`,
    { Cookie: `mh_session=${webUserCred}` },
  );
  activeWs = ws1.ws;
  assert.ok(ws1.snapshot.savedSuggestions.some(s => s.text === 'Check projA diff'));
  ws1.ws.close();
  activeWs = null;

  await fetch(`${baseUrl}/api/saved-suggestions`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      action: 'save',
      item: {
        hostId: 'mac-sim',
        cwd: projA,
        source: 'codex',
        text: 'Post-disconnect suggestion',
      },
    }),
  });

  const ws2 = await connectWsAndGetSnapshot(
    `ws://127.0.0.1:${hub.port}/ws/client?token=${cred}`,
    { Cookie: `mh_session=${webUserCred}` },
  );
  activeWs = ws2.ws;
  assert.ok(ws2.snapshot.savedSuggestions.some(s => s.text === 'Post-disconnect suggestion'));
  assert.ok(ws2.snapshot.jobs.some(j => j.id === job.id));
  ws2.ws.close();
  activeWs = null;

  // 7. Turn off ALL new features via /api/features (first disable orcaPlugin so desktopUserSession can turn off), then restart Hub
  const disablePluginFirst = await fetch(`${baseUrl}/api/features`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      orcaReadOnly: false,
      nativeObserve: false,
      orcaPlugin: false,
      orcaDrafts: false,
      orcaDirectSend: false,
      desktopUserSession: false,
    }),
  });
  assert.equal(disablePluginFirst.status, 200);
  const disabledFeatures = ((await disablePluginFirst.json()) as { features: Record<string, boolean> }).features;
  assert.deepEqual(disabledFeatures, {
    orcaReadOnly: false,
    nativeObserve: false,
    orcaPlugin: false,
    orcaDrafts: false,
    orcaDirectSend: false,
    desktopUserSession: false,
  });

  await hub.close();

  // Check raw SQLite PRAGMA user_version = 2
  const dbPath = path.join(hubDir, 'multiharness.db');
  const rawDb = new DatabaseSync(dbPath);
  const pragmaRow = rawDb.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(pragmaRow.user_version, 2);
  rawDb.close();

  // Restart daemon with all new features disabled and verify prior data loads cleanly
  hub = await createDaemon({
    mode: 'hub',
    port: 0,
    host: '127.0.0.1',
    dataDir: hubDir,
    pwaDir: pwaDistDir,
    token: cred,
    hostId: 'mac-sim',
    hostName: 'Mac Sim',
    nativeRoot: root,
    nativeCwd: projA,
    features: {
      orcaReadOnly: false,
      nativeObserve: false,
      orcaPlugin: false,
      orcaDrafts: false,
      orcaDirectSend: false,
      desktopUserSession: false,
    },
  });

  assert.equal(hub.store.getSchemaVersion(), 2);
  const snapAfterRestart = await hub.getSnapshot();
  assert.ok(snapAfterRestart.jobs.some(j => j.id === job.id));
  assert.ok(snapAfterRestart.sessions.some(s => s.sessionId === createdSession.sessionId));
  assert.ok(snapAfterRestart.approvals.some(a => a.id === pendingApr.id && a.state === 'approved'));
  assert.ok(snapAfterRestart.savedSuggestions.some(s => s.text === 'Check projA diff'));
  assert.ok(snapAfterRestart.savedSuggestions.some(s => s.text === 'Post-disconnect suggestion'));
  for (const gid of savedGroupIds) {
    assert.ok(snapAfterRestart.projectGroups.some(g => g.id === gid));
  }
});
