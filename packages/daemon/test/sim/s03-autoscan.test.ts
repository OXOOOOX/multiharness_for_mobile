import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HostInfo, NativeEntry } from '@multiharness/protocol';
import { createDaemon } from '../../src/index.js';
import { NativeSessions } from '../../src/runtime/nativeSessions.js';
import { ObservationManager } from '../../src/runtime/observer.js';
import { SqliteStore } from '../../src/store/sqliteStore.js';

test('S03/B3/T7: subscribe-before-paginate merges mid-scan session without duplicates, honors 15-min TTL, preserves cache on transient empty page, and filters hidden job sessions', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s03-')));
  const cwd = join(root, 'project-a');
  mkdirSync(cwd, { recursive: true });

  // Verify Orca & Bots disabled cleanly in Hub
  const hub = await createDaemon({
    mode: 'hub-only',
    port: 0,
    host: '127.0.0.1',
    dataDir: join(root, 'hub'),
    token: 'sim-s03-tok',
    hostId: 'mac-sim',
    noAuth: true,
    features: { orcaReadOnly: false },
  }, []);
  t.after(async () => {
    await hub.close();
  });

  assert.equal(hub.getFeatures().orcaReadOnly, false);
  const snap = await hub.getSnapshot();
  assert.equal(snap.bots, undefined);
  assert.equal(hub.orcaClient.getConnection().status, 'disabled');

  // 1. ObservationManager.scanProject subscribe-before-paginate & 15-min TTL & transient empty page
  let fakeClock = Date.parse('2026-12-13T01:00:00.000Z');
  const observer = new ObservationManager({ now: () => fakeClock });
  t.after(() => observer.close());

  let listCallCount = 0;
  let returnEmptyPage = false;
  let subscribedOrder: string[] = [];

  const scanner = {
    subscribeList: async (onChange: (entries: NativeEntry[]) => void) => {
      subscribedOrder.push('subscribeList');
      // Save callback to fire mid-pagination
      (scanner as { emitChange?: (entries: NativeEntry[]) => void }).emitChange = onChange;
    },
    list: async (cursor?: string) => {
      listCallCount++;
      subscribedOrder.push(`list:${cursor ?? 'page1'}`);
      if (returnEmptyPage) {
        return { entries: [] };
      }
      if (!cursor) {
        // Mid-pagination event arrives before page 2 completes!
        const emitChange = (scanner as { emitChange?: (entries: NativeEntry[]) => void }).emitChange;
        emitChange?.([
          { externalSessionId: 'ext-1', title: 'Thread 1 Updated', cwd, updatedAt: '2026-12-13T01:00:05.000Z' },
          { externalSessionId: 'ext-new-mid', title: 'Created Mid-Scan', cwd, updatedAt: '2026-12-13T01:00:06.000Z' },
        ]);
        return {
          entries: [
            { externalSessionId: 'ext-1', title: 'Thread 1', cwd, updatedAt: '2026-12-13T01:00:00.000Z' },
          ],
          nextCursor: 'cursor-2',
        };
      }
      return {
        entries: [
          { externalSessionId: 'ext-2', title: 'Thread 2', cwd, updatedAt: '2026-12-13T01:00:02.000Z' },
          // Duplicate of mid-scan change should deduplicate cleanly
          { externalSessionId: 'ext-new-mid', title: 'Created Mid-Scan', cwd, updatedAt: '2026-12-13T01:00:06.000Z' },
        ],
      };
    },
  };

  const firstScan = await observer.scanProject({
    hostId: 'mac-sim',
    sourceKind: 'codex_desktop',
    cwd,
    scanner,
  });

  assert.equal(subscribedOrder[0], 'subscribeList');
  assert.deepEqual(subscribedOrder.slice(1), ['list:page1', 'list:cursor-2']);
  assert.equal(firstScan.fromCache, false);
  assert.equal(firstScan.stale, false);
  const ids = firstScan.entries.map((e) => e.externalSessionId).sort();
  assert.deepEqual(ids, ['ext-1', 'ext-2', 'ext-new-mid']);
  assert.equal(firstScan.entries.find((e) => e.externalSessionId === 'ext-1')?.title, 'Thread 1 Updated');

  // Within 15-min TTL -> ensureProjectDiscovered uses cache without calling scanner.list
  fakeClock += 14 * 60_000;
  const cachedScan = await observer.ensureProjectDiscovered({
    hostId: 'mac-sim',
    sourceKind: 'codex_desktop',
    cwd,
    scanner,
  });
  assert.equal(cachedScan.fromCache, true);
  assert.equal(cachedScan.stale, false);
  assert.equal(listCallCount, 2);

  // Advance past 15-min TTL -> triggers re-discovery
  fakeClock += 60_001;
  const refreshedScan = await observer.ensureProjectDiscovered({
    hostId: 'mac-sim',
    sourceKind: 'codex_desktop',
    cwd,
    scanner,
  });
  assert.equal(refreshedScan.fromCache, false);
  assert.equal(refreshedScan.stale, false);
  assert.equal(listCallCount, 4);

  // Transient empty page after valid cache -> cached entries are NOT deleted, marked stale: true
  returnEmptyPage = true;
  fakeClock += 15 * 60_000 + 1;
  const emptyScan = await observer.ensureProjectDiscovered({
    hostId: 'mac-sim',
    sourceKind: 'codex_desktop',
    cwd,
    scanner,
  });
  assert.equal(emptyScan.stale, true);
  assert.equal(emptyScan.entries.length, 3);
  assert.ok(emptyScan.entries.every((e) => e.stale === true));
  assert.deepEqual(
    emptyScan.entries.map((e) => e.externalSessionId).sort(),
    ['ext-1', 'ext-2', 'ext-new-mid'],
  );

  // 2. NativeSessions filters excludedJobSessionIds so hidden background job sessions never leak into main listings
  const peerBin = join(root, 'peer-list.cjs');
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
        send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } } });
      } else if (method === 'session/list') {
        send({
          id,
          result: {
            sessions: [
              { sessionId: 'ext-visible-1', title: 'Visible Thread', cwd: params.cwd },
              { sessionId: 'ext-hidden-job-1', title: 'Background Job Secret', cwd: params.cwd },
              { sessionId: 'ext-hidden-job-2', title: 'Background Bot Subtask', cwd: params.cwd },
            ],
          },
        });
      } else if (id !== undefined) {
        send({ id, result: {} });
      }
    });
    `,
    { mode: 0o755 },
  );

  const patchFile = join(root, 'dsh-s03.yml');
  writeFileSync(
    patchFile,
    JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'local', model: 'sim-model' } },
      { id: 'llm-pi-ai', config: { providers: { local: { baseURL: 'http://127.0.0.1:18092/v1' } } } },
    ]),
  );
  const oldPatch = process.env.DSH_LOCAL_PATCH;
  process.env.DSH_LOCAL_PATCH = patchFile;

  const peerWrapper = process.platform === 'win32'
    ? (() => {
        const cmd = join(root, 'peer-list.cmd');
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${peerBin}" %*\r\n`);
        return cmd;
      })()
    : peerBin;

  const store = new SqliteStore(join(root, 'native-db'));
  const hostInfo: HostInfo = {
    hostId: 'mac-sim',
    name: 'Mac Sim',
    platform: process.platform,
    arch: process.arch,
    mode: 'hub',
    online: true,
    addresses: [],
    nativeCwd: cwd,
    harnesses: [
      {
        kind: 'deepseek',
        displayName: 'DSH Sim',
        available: true,
        binaryPath: peerWrapper,
        acp: true,
        capabilities: { streamingJson: true, resumeSession: true, worktreeSupport: false, interactiveApproval: false },
      },
    ],
    lastSeenAt: new Date(fakeClock).toISOString(),
  };

  const excluded = new Set(['ext-hidden-job-1', 'ext-hidden-job-2']);
  const nativeSessions = new NativeSessions(
    hostInfo,
    store,
    {
      save: (s) => store.upsertSession(s),
      running: () => false,
      start: async () => {},
      abort: async (id) => store.getSession(id)!,
    },
    root,
    { now: () => fakeClock, excludedJobSessionIds: () => excluded },
  );
  t.after(async () => {
    await nativeSessions.close();
    store.close();
    if (oldPatch === undefined) delete process.env.DSH_LOCAL_PATCH;
    else process.env.DSH_LOCAL_PATCH = oldPatch;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const listed = await nativeSessions.handle({
    hostId: 'mac-sim',
    harness: 'deepseek',
    cwd,
    action: 'list',
  });
  assert.deepEqual(
    listed.entries?.map((e) => e.externalSessionId),
    ['ext-visible-1'],
  );
  // Hidden session was never cached into discovered map either
  await assert.rejects(
    nativeSessions.handle({
      hostId: 'mac-sim',
      harness: 'deepseek',
      cwd,
      action: 'preview',
      externalSessionId: 'ext-hidden-job-1',
    }),
    /重新发现会话/,
  );
});
