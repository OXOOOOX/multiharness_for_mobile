import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HostInfo } from '@multiharness/protocol';
import {
  bootstrapProxyEnvironment,
  mergeNoProxy,
  parseMacScutilProxy,
  parseWindowsRegProxy,
  sanitizeProxySummary,
} from '../src/config.js';
import { acquireDataDirLock } from '../src/index.js';
import { ApprovalGate } from '../src/runtime/approvalGate.js';
import { parseAssistantPlan } from '../src/runtime/assistant.js';
import { JobCoordinator } from '../src/runtime/jobCoordinator.js';
import { detectFatalAgentOutputError } from '../src/runtime/jobRunner.js';
import { deduplicateRestartedReport } from '../src/runtime/nativeSessions.js';
import {
  isCatastrophicCommand,
  isSafeReadOnlyCommand,
  isWithinWorkspaceCommand,
} from '../src/runtime/sessionManager.js';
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

test('deduplicateRestartedReport removes truncated first report while keeping preamble and final report', () => {
  const truncated = [
    '已完成核对，下面开始输出汇总。',
    '',
    '## 一、核心结论',
    '',
    '这是一段在重连之前输出的部分报告内容，包括表格和若干说明文字。'.repeat(6),
    '',
    '| 讲座 | 2023-11-04 | 场馆',
    '',
    '## 一、核心结论',
    '',
    '这是重连后重新输出的完整报告结论。',
    '',
    '## 二、详细清单',
    '',
    '全部内容已完整结束。',
  ].join('\n');

  const cleaned = deduplicateRestartedReport(truncated);
  assert.match(cleaned, /^已完成核对，下面开始输出汇总。/);
  assert.equal((cleaned.match(/## 一、核心结论/g) ?? []).length, 1);
  assert.match(cleaned, /全部内容已完整结束。$/);
  assert.doesNotMatch(cleaned, /场馆/);

  const normal = '## 一、核心结论\n\n一切正常。\n\n## 二、说明\n\n无重复。';
  assert.equal(deduplicateRestartedReport(normal), normal);
});

test('proxy parsers, sanitizer, mergeNoProxy, and bootstrapProxyEnvironment work cross-platform', async () => {
  const macOut = [
    '<dictionary> {',
    '  HTTPEnable : 1',
    '  HTTPPort : 8080',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPSEnable : 1',
    '  HTTPSPort : 7897',
    '  HTTPSProxy : 127.0.0.1',
    '}',
  ].join('\n');
  assert.equal(parseMacScutilProxy(macOut), 'http://127.0.0.1:7897');
  assert.equal(parseMacScutilProxy('  HTTPSEnable : 0\n  HTTPEnable : 0'), null);

  const winSingle = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    127.0.0.1:7897',
  ].join('\r\n');
  assert.deepEqual(parseWindowsRegProxy(winSingle), {
    enabled: true,
    server: 'http://127.0.0.1:7897',
  });

  const winMulti = [
    '    ProxyEnable    REG_DWORD    0x0',
    '    ProxyServer    REG_SZ    http=127.0.0.1:1080;https=127.0.0.1:7897',
  ].join('\r\n');
  assert.deepEqual(parseWindowsRegProxy(winMulti), {
    enabled: false,
    server: 'http://127.0.0.1:7897',
  });

  const credsUrl = 'http://' + 'sample-user' + ':' + 'sample-auth' + '@127.0.0.1:7897';
  assert.equal(
    sanitizeProxySummary(credsUrl, 'system'),
    '127.0.0.1:7897 (系统代理)',
  );
  assert.equal(
    mergeNoProxy('localhost, 10.0.0.5', ['10.0.0.5', '10.0.0.8']),
    'localhost,10.0.0.5,127.0.0.1,::1,.local,10.0.0.8',
  );

  const env: NodeJS.ProcessEnv = { NO_PROXY: 'corp.internal' };
  const probeUrl = 'http://' + 'demo-user' + ':' + 'demo-auth' + '@127.0.0.1:7897';
  const summary = await bootstrapProxyEnvironment({
    env,
    hubUrl: 'ws://10.0.0.43:4310/ws/daemon',
    fallbackHub: 'ws://127.0.0.1:14310/ws/daemon',
    probeSystemProxy: async () => probeUrl,
  });
  assert.equal(summary, '127.0.0.1:7897 (系统代理)');
  assert.equal(env.HTTPS_PROXY, probeUrl);
  assert.equal(env.HTTP_PROXY, probeUrl);
  assert.match(env.NO_PROXY ?? '', /\b10\.0\.0\.43\b/);
  assert.match(env.NO_PROXY ?? '', /\b127\.0\.0\.1\b/);
  assert.match(env.NO_PROXY ?? '', /\bcorp\.internal\b/);
});

test('permission policy helpers classify read-only, workspace-scoped, and catastrophic commands', () => {
  // Safe read-only commands
  assert.equal(
    isSafeReadOnlyCommand(
      'Read docs',
      JSON.stringify({
        command: "Get-Content -LiteralPath '使用说明.md' -Encoding UTF8; Select-String -Path 'a.py' -Pattern 'foo'",
        cwd: 'C:\\work\\chat',
      }),
    ),
    true,
  );
  assert.equal(
    isSafeReadOnlyCommand(
      'SQLite ro',
      JSON.stringify({ command: "sqlite3 file.db 'select 1' 2>&1", cwd: 'C:\\work\\chat' }),
    ),
    true,
  );
  assert.equal(
    isSafeReadOnlyCommand(
      'Git ls-files',
      JSON.stringify({ command: 'git --no-optional-locks ls-files -- packages', cwd: 'C:\\work\\repo' }),
    ),
    true,
  );
  assert.equal(
    isSafeReadOnlyCommand(
      'PowerShell placeholder',
      JSON.stringify({ command: "Get-Content -LiteralPath 'a.toml'; Write-Host '<CODEX_HOME>'", cwd: 'C:\\work\\repo' }),
    ),
    true,
  );
  // Reject mutations, redirects, downloads, diffs
  assert.equal(
    isSafeReadOnlyCommand('Write', JSON.stringify({ command: 'echo hi > out.txt', cwd: 'C:\\work\\chat' })),
    false,
  );
  assert.equal(
    isSafeReadOnlyCommand('OutFile', JSON.stringify({ command: 'Get-Content a.txt | Out-File b.txt', cwd: 'C:\\work\\chat' })),
    false,
  );
  assert.equal(
    isSafeReadOnlyCommand('GitCheckout', JSON.stringify({ command: 'git checkout main', cwd: 'C:\\work\\repo' })),
    false,
  );
  assert.equal(
    isSafeReadOnlyCommand('Del', JSON.stringify({ command: 'Remove-Item foo.txt', cwd: 'C:\\work\\chat' })),
    false,
  );
  assert.equal(
    isSafeReadOnlyCommand('Diff', 'Get-Content a.md', '--- a\n+++ b\n'),
    false,
  );
  assert.equal(
    isSafeReadOnlyCommand('Download', "python -c \"import urllib.request; urllib.request.urlopen('https://example.com')\""),
    false,
  );

  // Workspace boundary checks
  assert.equal(
    isWithinWorkspaceCommand(
      JSON.stringify({ command: '.venv\\Scripts\\python.exe export.py', cwd: 'C:\\work\\chat' }),
      'C:\\work\\chat',
    ),
    true,
  );
  assert.equal(
    isWithinWorkspaceCommand(
      JSON.stringify({ command: 'echo x > %TEMP%\\tmp.txt', cwd: 'C:\\work\\chat' }),
      'C:\\work\\chat',
    ),
    false,
  );
  assert.equal(
    isWithinWorkspaceCommand(
      JSON.stringify({ command: 'ls', cwd: 'C:\\other' }),
      'C:\\work\\chat',
    ),
    false,
  );

  // Catastrophic command guard
  assert.equal(isCatastrophicCommand('rm -rf /'), true);
  assert.equal(isCatastrophicCommand('format C: /y'), true);
  assert.equal(isCatastrophicCommand('Get-ChildItem exports'), false);
});

test('parseAssistantPlan gates externalSessionId and JobCoordinator binds native_default + continueSession', async () => {
  const { store, cleanup } = makeTempStore();
  const host: HostInfo = {
    hostId: 'ws-dev',
    name: 'dev-node',
    platform: 'win32',
    arch: 'x64',
    mode: 'hub',
    online: true,
    addresses: ['10.0.0.2'],
    nativeCwd: 'C:\\work\\chat',
    harnesses: [
      {
        kind: 'codex',
        displayName: 'Codex CLI',
        available: true,
        acp: true,
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: true,
        },
      },
    ],
    lastSeenAt: '2026-12-20T10:00:00.000Z',
  };

  // Rejected when externalSessionId is not allowlisted
  const rawPlan = JSON.stringify({
    kind: 'agent',
    mode: 'native',
    hostId: 'ws-dev',
    harness: 'codex',
    prompt: 'continue',
    message: 'continue session',
    externalSessionId: 'ext_123',
  });
  assert.throws(() => parseAssistantPlan(rawPlan, [host], []));
  const parsed = parseAssistantPlan(rawPlan, [host], [], new Set(['ext_123']));
  assert.equal(parsed.kind, 'agent');
  if (parsed.kind === 'agent') {
    assert.equal(parsed.externalSessionId, 'ext_123');
  }

  // native_default saved & propagated, .venv exclude wording clarified
  store.upsertHost(host);
  const group = store.editProjectGroup({
    action: 'save',
    name: 'ChatSync',
    accessMode: 'native_default',
    members: [
      {
        hostId: 'ws-dev',
        cwd: 'C:\\work\\chat',
        excludePaths: ['.venv', '__pycache__'],
      },
    ],
  }).saved!;
  assert.equal(group.accessMode, 'native_default');

  const coordinator = new JobCoordinator({
    hubHostId: 'ws-dev',
    store,
    approvals: new ApprovalGate(store),
    hosts: () => [host],
    publish: () => {},
    dispatch: async () => undefined,
    plan: async (input) => ({
      kind: 'agent',
      mode: 'native',
      hostId: 'ws-dev',
      harness: 'codex',
      prompt: input.goal,
      message: 'run native',
    }),
  });
  try {
    const job = coordinator.submit({
      requestId: 'nd_cont_1',
      goal: 'refresh chat',
      assistant: 'codex',
      mode: 'native',
      projectGroupId: group.id,
      continueSession: {
        hostId: 'ws-dev',
        harness: 'codex',
        cwd: 'C:\\work\\chat',
        externalSessionId: 'ext_123',
      },
    });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (store.getJob(job.id)?.status !== 'planning') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const planned = store.getJob(job.id);
    assert.equal(planned?.status, 'awaiting_approval');
    assert.equal(planned?.plan?.kind, 'agent');
    if (planned?.plan?.kind === 'agent') {
      assert.equal(planned.plan.accessMode, 'native_default');
      assert.equal(planned.plan.externalSessionId, 'ext_123');
      assert.match(planned.plan.prompt, /沿用原端客户端权限/);
      assert.match(planned.plan.prompt, /不受限/);
    }
  } finally {
    await coordinator.close();
    cleanup();
  }
});
