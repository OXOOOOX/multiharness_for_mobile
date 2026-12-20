import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HostInfo } from '@multiharness/protocol';
import { acquireDataDirLock } from '../src/index.js';
import { detectFatalAgentOutputError } from '../src/runtime/jobRunner.js';
import { SqliteStore } from '../src/store/sqliteStore.js';

function makeSpoke(overrides: Partial<HostInfo>): HostInfo {
  return {
    hostId: 'win-a',
    name: 'workstation',
    platform: 'win32',
    arch: 'x64',
    mode: 'spoke',
    online: false,
    connection: 'direct',
    addresses: ['10.0.0.2'],
    harnesses: [],
    lastSeenAt: '2026-12-20T10:00:00.000Z',
    ...overrides,
  };
}

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-reliability-'));
  const store = new SqliteStore(dir);
  return {
    store,
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('detectFatalAgentOutputError flags short fatal connectivity and auth errors', () => {
  const codexTimeout =
    "Codex can't reach chatgpt.com. Check your connection and try again. (workspace routing discovery timed out)";
  const codexErr = detectFatalAgentOutputError(codexTimeout);
  assert.ok(codexErr);
  assert.match(codexErr, /HTTP_PROXY\/HTTPS_PROXY/);

  const agEof =
    'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF';
  const agErr = detectFatalAgentOutputError(agEof);
  assert.ok(agErr);
  assert.match(agErr, /网络连接失败/);

  const authErr = detectFatalAgentOutputError('Error: 401 unauthorized');
  assert.ok(authErr);
  assert.match(authErr, /执行端 Agent 失败/);
});

test('detectFatalAgentOutputError ignores normal output and long reports quoting error snippets', () => {
  assert.equal(detectFatalAgentOutputError('已完成查询，共找到 3 条记录。'), null);
  assert.equal(detectFatalAgentOutputError('   '), null);
  const longReport =
    "Codex can't reach chatgpt.com " + '说明内容'.repeat(400);
  assert.ok(longReport.length > 1200);
  assert.equal(detectFatalAgentOutputError(longReport), null);
});

test('mergeDuplicateSpokeHosts merges offline tunnel duplicate and migrates project groups without duplicates', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const oldTunnel = makeSpoke({
      hostId: 'ws-tunnel',
      connection: 'tunnel',
      addresses: ['127.0.0.1'],
      lastSeenAt: '2026-12-20T09:00:00.000Z',
    });
    const newDirect = makeSpoke({
      hostId: 'ws-direct',
      connection: 'direct',
      online: true,
      addresses: ['10.0.0.2'],
      lastSeenAt: '2026-12-20T10:00:00.000Z',
    });
    const otherActive = makeSpoke({
      hostId: 'ws-active-other',
      connection: 'tunnel',
      online: true,
      addresses: ['10.0.0.9'],
      lastSeenAt: '2026-12-20T10:01:00.000Z',
    });

    store.upsertHost(oldTunnel);
    store.upsertHost(newDirect);
    store.upsertHost(otherActive);

    // Group 1 references only oldTunnel -> should migrate to newDirect
    store.editProjectGroup({
      action: 'save',
      name: 'Alpha',
      members: [{ hostId: 'ws-tunnel', cwd: 'C:\\work\\alpha' }],
    });
    // Group 2 references both oldTunnel and newDirect for the same cwd -> should deduplicate
    const savedBeta = store.editProjectGroup({
      action: 'save',
      name: 'Beta',
      members: [{ hostId: 'ws-tunnel', cwd: 'C:\\work\\beta' }],
    }).saved!;
    store.editProjectGroup({
      action: 'save',
      id: savedBeta.id,
      revision: savedBeta.revision,
      name: 'Beta',
      members: [
        { hostId: 'ws-tunnel', cwd: 'C:\\work\\beta' },
        { hostId: 'ws-direct', cwd: 'C:\\work\\beta' },
      ],
    });

    const merged = store.mergeDuplicateSpokeHosts(
      newDirect,
      new Set(['ws-direct', 'ws-active-other']),
    );
    assert.deepEqual(merged.removedHostIds, ['ws-tunnel']);
    assert.equal(merged.migratedProjectGroups.length, 2);

    const hosts = store.listHosts().map((h) => h.hostId).sort();
    assert.deepEqual(hosts, ['ws-active-other', 'ws-direct']);

    const groups = store.listProjectGroups();
    const alpha = groups.find((g) => g.name === 'Alpha')!;
    assert.deepEqual(alpha.members, [{ hostId: 'ws-direct', cwd: 'C:\\work\\alpha' }]);
    const beta = groups.find((g) => g.name === 'Beta')!;
    assert.deepEqual(beta.members, [{ hostId: 'ws-direct', cwd: 'C:\\work\\beta' }]);
  } finally {
    cleanup();
  }
});

test('deduplicateOfflineSpokeHosts keeps host referenced by project groups', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const olderReferenced = makeSpoke({
      hostId: 'ws-ref',
      connection: 'direct',
      addresses: ['10.0.0.2'],
      lastSeenAt: '2026-12-20T08:00:00.000Z',
    });
    const newerUnreferenced = makeSpoke({
      hostId: 'ws-unref',
      connection: 'tunnel',
      addresses: ['127.0.0.1'],
      lastSeenAt: '2026-12-20T12:00:00.000Z',
    });
    store.upsertHost(olderReferenced);
    store.upsertHost(newerUnreferenced);
    store.editProjectGroup({
      action: 'save',
      name: 'Docs',
      members: [{ hostId: 'ws-ref', cwd: 'C:\\work\\docs' }],
    });

    const result = store.deduplicateOfflineSpokeHosts();
    assert.deepEqual(result.removedHostIds, ['ws-unref']);
    assert.deepEqual(
      store.listHosts().map((h) => h.hostId),
      ['ws-ref'],
    );
  } finally {
    cleanup();
  }
});

test('acquireDataDirLock reclaims stale PID lock, blocks live PID, and cleans up on release', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-lock-'));
  const lockPath = path.join(dir, 'daemon.lock');
  let child: ReturnType<typeof spawn> | undefined;
  try {
    // 1. Stale dead PID lock should be reclaimed cleanly.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, hostId: 'ws-stale' }), 'utf8');
    const release1 = acquireDataDirLock(dir, 'ws-test');
    assert.equal(fs.existsSync(lockPath), true);
    const content = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid: number; hostId: string };
    assert.equal(content.pid, process.pid);
    assert.equal(content.hostId, 'ws-test');
    release1();
    assert.equal(fs.existsSync(lockPath), false);

    // 2. Live foreign PID lock should reject concurrent daemon startup.
    child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
    assert.ok(child.pid);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: child.pid, hostId: 'ws-live' }), 'utf8');
    assert.throws(
      () => acquireDataDirLock(dir, 'ws-test'),
      /已被另一个 MultiHarness 进程/,
    );

    // 3. Once the live process exits, acquiring succeeds again.
    const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()));
    child.kill('SIGTERM');
    await exited;
    child = undefined;

    const release2 = acquireDataDirLock(dir, 'ws-test');
    assert.equal(fs.existsSync(lockPath), true);
    release2();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
