import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectSessionKey, type HostInfo, type SourceCapabilityProfile } from '@multiharness/protocol';
import { AntigravityAdapter } from '../../src/runtime/antigravity/adapter.js';
import { CapabilityRegistry, capabilityScopeKey } from '../../src/runtime/capabilities.js';
import { NativeSessions } from '../../src/runtime/nativeSessions.js';
import { OrcaBindingManager } from '../../src/runtime/orca/bindings.js';
import { ProjectGit } from '../../src/runtime/projectGit.js';
import { SqliteStore } from '../../src/store/sqliteStore.js';

function gitExec(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=SimTest', '-c', 'user.email=sim@example.com', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function makeFakeAcpPeer(dir: string, sharedId: string): string {
  const script = join(dir, 'peer.cjs');
  writeFileSync(
    script,
    `#!/usr/bin/env node
    if (process.argv.includes('--version')) { console.log('dsh-sim 1.0.0'); process.exit(0); }
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } } } });
      } else if (method === 'session/list') {
        send({ id, result: { sessions: [{ sessionId: ${JSON.stringify(sharedId)}, title: 'Shared ID Thread', cwd: params.cwd }] } });
      } else if (method === 'session/load') {
        send({ id, result: { sessionId: params.sessionId, configOptions: [{ id: 'model', currentValue: JSON.stringify(['local', 'sim-model']) }] } });
      } else if (id !== undefined) {
        send({ id, result: {} });
      }
    });
    `,
    { mode: 0o755 },
  );
  if (process.platform === 'win32') {
    const cmd = join(dir, 'peer.cmd');
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  return script;
}

test('S02/B1: identical project name, branch, and externalSessionId remain strictly isolated across hosts and accountScopes', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s02-iso-')));
  const macProject = join(root, 'mac-root', 'repo-alpha');
  const bbkProject = join(root, 'bbk-root', 'repo-alpha');
  const outsideRoot = join(root, 'unauthorized-secret-dir');
  mkdirSync(macProject, { recursive: true });
  mkdirSync(bbkProject, { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  writeFileSync(join(outsideRoot, 'secret.txt'), 'MUST_NOT_BE_READ');

  const sharedExtId = 'ext-shared-001';
  const peerBin = makeFakeAcpPeer(root, sharedExtId);
  const patchFile = join(root, 'dsh-s02.yml');
  writeFileSync(
    patchFile,
    JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'local', model: 'sim-model' } },
      { id: 'llm-pi-ai', config: { providers: { local: { baseURL: 'http://127.0.0.1:18091/v1' } } } },
    ]),
  );
  const oldPatch = process.env.DSH_LOCAL_PATCH;
  process.env.DSH_LOCAL_PATCH = patchFile;

  const storeMac = new SqliteStore(join(root, 'db-mac'));
  const storeBbk = new SqliteStore(join(root, 'db-bbk'));
  t.after(() => {
    if (oldPatch === undefined) delete process.env.DSH_LOCAL_PATCH;
    else process.env.DSH_LOCAL_PATCH = oldPatch;
  });

  // 1. projectSessionKey separation across hostId and accountScope even with identical project/branch/ID
  const kMacWork = projectSessionKey({ hostId: 'mac-sim', cwd: macProject, harness: 'codex', accountScope: 'acct-work', externalSessionId: sharedExtId });
  const kMacPersonal = projectSessionKey({ hostId: 'mac-sim', cwd: macProject, harness: 'codex', accountScope: 'acct-personal', externalSessionId: sharedExtId });
  const kBbkWork = projectSessionKey({ hostId: 'bbk-sim', cwd: bbkProject, harness: 'codex', accountScope: 'acct-work', externalSessionId: sharedExtId });
  assert.equal(new Set([kMacWork, kMacPersonal, kBbkWork]).size, 3);

  // 2. CapabilityRegistry separation across (hostId, accountScope, sourceKind)
  const capReg = new CapabilityRegistry(storeMac);
  const baseCap = (hostId: string, accountScope: string, observationMode: SourceCapabilityProfile['observationMode']): SourceCapabilityProfile => ({
    scopeKey: capabilityScopeKey(hostId, accountScope, 'codex_cli'),
    hostId,
    accountScope,
    sourceKind: 'codex_cli',
    harness: 'codex',
    version: '1.0.0',
    configHash: `hash-${hostId}-${accountScope}`,
    canDiscover: true,
    canReadReplay: true,
    canFollowReadonly: false,
    canContinueSameThread: true,
    canReleaseHandoff: true,
    nativeVisibility: 'verified_visible',
    canLocateExact: true,
    backgroundHistoryIsolation: 'unverified',
    observationMode,
    granularity: 'full_turn',
    availability: 'ready',
    verifiedAt: new Date().toISOString(),
  });
  capReg.record(baseCap('mac-sim', 'acct-work', 'live_events'));
  capReg.record(baseCap('mac-sim', 'acct-personal', 'index_only'));
  capReg.record(baseCap('bbk-sim', 'acct-work', 'snapshot_poll'));

  assert.equal(capReg.get({ hostId: 'mac-sim', accountScope: 'acct-work', sourceKind: 'codex_cli' })?.observationMode, 'live_events');
  assert.equal(capReg.get({ hostId: 'mac-sim', accountScope: 'acct-personal', sourceKind: 'codex_cli' })?.observationMode, 'index_only');
  assert.equal(capReg.get({ hostId: 'bbk-sim', accountScope: 'acct-work', sourceKind: 'codex_cli' })?.observationMode, 'snapshot_poll');

  // 3. NativeSessions strict isolation across hosts and accountScopes + rejection of outsideRoot
  const makeHost = (hostId: string, nativeCwd: string): HostInfo => ({
    hostId,
    name: hostId,
    platform: process.platform,
    arch: process.arch,
    mode: hostId === 'mac-sim' ? 'hub' : 'spoke',
    online: true,
    addresses: [],
    nativeCwd,
    harnesses: [
      {
        kind: 'deepseek',
        displayName: 'DSH ACP Sim',
        available: true,
        binaryPath: peerBin,
        acp: true,
        capabilities: { streamingJson: true, resumeSession: true, worktreeSupport: false, interactiveApproval: false },
      },
    ],
    lastSeenAt: new Date().toISOString(),
  });

  const macNative = new NativeSessions(
    makeHost('mac-sim', macProject),
    storeMac,
    {
      save: (s) => storeMac.upsertSession(s),
      running: () => false,
      start: async () => {},
      abort: async (id) => storeMac.getSession(id)!,
    },
    join(root, 'mac-root'),
  );
  const bbkNative = new NativeSessions(
    makeHost('bbk-sim', bbkProject),
    storeBbk,
    {
      save: (s) => storeBbk.upsertSession(s),
      running: () => false,
      start: async () => {},
      abort: async (id) => storeBbk.getSession(id)!,
    },
    join(root, 'bbk-root'),
  );
  t.after(async () => {
    await macNative.close();
    await bbkNative.close();
    storeMac.close();
    storeBbk.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Populate discovery under mac-sim / acct-work
  const macList = await macNative.handle({
    hostId: 'mac-sim',
    harness: 'deepseek',
    cwd: macProject,
    action: 'list',
    accountScope: 'acct-work',
  });
  assert.equal(macList.entries?.[0]?.externalSessionId, sharedExtId);

  // Requesting preview with wrong accountScope or wrong hostId fails cleanly
  await assert.rejects(
    macNative.handle({ hostId: 'mac-sim', harness: 'deepseek', cwd: macProject, action: 'preview', externalSessionId: sharedExtId, accountScope: 'acct-personal' }),
    /重新发现会话/,
  );
  await assert.rejects(
    macNative.handle({ hostId: 'bbk-sim', harness: 'deepseek', cwd: macProject, action: 'preview', externalSessionId: sharedExtId, accountScope: 'acct-work' }),
    /目标设备不匹配/,
  );

  // Takeover on mac-sim acct-work binds session; takeover on bbk-sim acct-work creates separate session
  const macTakeover = await macNative.handle({
    hostId: 'mac-sim',
    harness: 'deepseek',
    cwd: macProject,
    action: 'takeover',
    externalSessionId: sharedExtId,
    accountScope: 'acct-work',
  });
  assert.equal(macTakeover.session?.hostId, 'mac-sim');
  assert.equal(macTakeover.session?.accountScope, 'acct-work');

  // Trying to bind/preview same session on mac-sim with acct-personal fails with accountScope mismatch
  await assert.rejects(
    macNative.handle({
      hostId: 'mac-sim',
      harness: 'deepseek',
      cwd: macProject,
      action: 'preview',
      sessionId: macTakeover.session!.sessionId,
      accountScope: 'acct-personal',
    }),
    /账号范围/,
  );

  await bbkNative.handle({
    hostId: 'bbk-sim',
    harness: 'deepseek',
    cwd: bbkProject,
    action: 'list',
    accountScope: 'acct-work',
  });
  const bbkTakeover = await bbkNative.handle({
    hostId: 'bbk-sim',
    harness: 'deepseek',
    cwd: bbkProject,
    action: 'takeover',
    externalSessionId: sharedExtId,
    accountScope: 'acct-work',
  });
  assert.notEqual(bbkTakeover.session?.sessionId, macTakeover.session?.sessionId);
  assert.equal(bbkTakeover.session?.hostId, 'bbk-sim');

  // Unauthorized directory (outsideRoot) is rejected without reading contents
  await assert.rejects(
    macNative.handle({ hostId: 'mac-sim', harness: 'deepseek', cwd: outsideRoot, action: 'list', accountScope: 'acct-work' }),
    /超出目标设备允许的根目录/,
  );

  // AntigravityAdapter also rejects transcript files outside allowedTranscriptRoot
  const agAllowed = join(root, 'ag-transcripts');
  mkdirSync(agAllowed, { recursive: true });
  const ag = new AntigravityAdapter(storeMac, 'mac-sim');
  const agBind = ag.registerBinding({ workspaceCwd: macProject, allowedTranscriptRoot: agAllowed });
  ag.authorizeThread(agBind.bindingId, 'conv-1');
  assert.throws(
    () => ag.readThread(agBind.bindingId, 'conv-1', { transcriptPath: join(outsideRoot, 'secret.txt') }),
    /超出绑定允许的 transcript 根目录/,
  );
});

test('S02/B2: worktree replacement marks Orca binding stale, changes instanceId, and ProjectGit blocks dirty/Orca-managed/busy trees', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-sim-s02-git-')));
  const allowedRoot = join(root, 'allowed');
  const repoDir = join(allowedRoot, 'repo-alpha');
  const outsideDir = join(root, 'outside-repo');
  const dataDir = join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'private.txt'), 'DO_NOT_INSPECT');

  gitExec(repoDir, 'init', '-q', '-b', 'main');
  gitExec(repoDir, 'config', 'user.name', 'SimTest');
  gitExec(repoDir, 'config', 'user.email', 'sim@example.com');
  writeFileSync(join(repoDir, 'README.md'), 'initial\n');
  gitExec(repoDir, 'add', '.');
  gitExec(repoDir, 'commit', '-qm', 'init');
  gitExec(repoDir, 'branch', 'feature');

  const store = new SqliteStore(dataDir);
  const orcaBindings = new OrcaBindingManager(store);
  let busyCheckout: string | null = null;

  const projectGit = new ProjectGit(
    allowedRoot,
    dataDir,
    (checkout) => {
      if (busyCheckout && checkout === busyCheckout) {
        throw new Error('工作区正被活跃会话占用，禁止切换或移除。');
      }
    },
    (checkout) => {
      const own = orcaBindings.getWorktreeOwnership('mac-sim', checkout);
      return own.manager === 'orca' || own.busy ? own : undefined;
    },
  );

  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Unauthorized directory outsideRoot rejected immediately without inspecting contents
  await assert.rejects(
    projectGit.handle({ hostId: 'mac-sim', cwd: outsideDir, action: 'inspect' }),
    /超出设备允许的根目录/,
  );

  // Create managed worktree via ProjectGit
  const created = await projectGit.handle({ hostId: 'mac-sim', cwd: repoDir, action: 'create', branch: 'wt-one' });
  const wtPath = created.cwd;
  const originalTree = created.worktrees.find((w) => w.path === wtPath)!;
  assert.ok(originalTree.instanceId);
  assert.equal(originalTree.managed, true);

  // Bind worktree to Orca and verify ownership + drift detection on instanceId mutation
  const binding = orcaBindings.bind({
    connectionId: 'orca-sim',
    orcaHostId: 'oh-mac',
    mhHostId: 'mac-sim',
    realCwd: wtPath,
    orcaWorkspaceId: 'ow-1',
    instanceId: originalTree.instanceId,
  });
  assert.equal(binding.status, 'active');

  // While Orca manages the worktree, switch/remove/create in that worktree are blocked
  await assert.rejects(
    projectGit.handle({ hostId: 'mac-sim', cwd: wtPath, action: 'switch', branch: 'feature' }),
    /Orca/,
  );
  await assert.rejects(
    projectGit.handle({ hostId: 'mac-sim', cwd: repoDir, action: 'remove', worktreePath: wtPath }),
    /Orca/,
  );

  // Replace worktree on disk (or mutate instanceId) -> old binding marks 'stale'
  const drifted = orcaBindings.detectDrift('orca-sim', [
    {
      orcaHostId: 'oh-mac',
      projectId: 'p1',
      repoId: 'r1',
      worktreeId: 'ow-1',
      instanceId: 'mutated-instance-id-999',
      path: wtPath,
    },
  ]);
  assert.equal(drifted.length, 1);
  assert.equal(drifted[0].status, 'stale');
  assert.equal(orcaBindings.getBinding(binding.bindingId)?.status, 'stale');

  // Stale Orca binding blocks writes until re-verified
  const staleOwnership = orcaBindings.getWorktreeOwnership('mac-sim', wtPath);
  assert.equal(staleOwnership.manager, 'unknown');
  assert.equal(staleOwnership.busy, true);
  await assert.rejects(
    projectGit.handle({ hostId: 'mac-sim', cwd: repoDir, action: 'remove', worktreePath: wtPath }),
    /漂移|失效/,
  );

  // Unbind stale binding so we can test real disk replacement, dirty, and busy states
  orcaBindings.unbind(binding.bindingId);

  // Remove and recreate Git worktree at same path -> instanceId changes on disk!
  await projectGit.handle({ hostId: 'mac-sim', cwd: repoDir, action: 'remove', worktreePath: wtPath });
  // Recreate manually via git worktree add at same path -> managed=false and new instanceId
  mkdirSync(wtPath, { recursive: true });
  gitExec(repoDir, 'worktree', 'add', '-q', wtPath, 'wt-one');
  const afterReplace = await projectGit.handle({ hostId: 'mac-sim', cwd: wtPath, action: 'inspect' });
  const replacedTree = afterReplace.worktrees.find((w) => w.path === wtPath)!;
  assert.ok(replacedTree.instanceId);
  assert.notEqual(replacedTree.instanceId, originalTree.instanceId);
  assert.equal(replacedTree.managed, false);

  // Dirty worktree blocks switch
  writeFileSync(join(wtPath, 'README.md'), 'dirty modification\n');
  await assert.rejects(
    projectGit.handle({ hostId: 'mac-sim', cwd: wtPath, action: 'switch', branch: 'feature' }),
    /未提交/,
  );
  gitExec(wtPath, 'checkout', '--', 'README.md');

  // Busy worktree blocks switch
  busyCheckout = wtPath;
  await assert.rejects(
    projectGit.handle({ hostId: 'mac-sim', cwd: wtPath, action: 'switch', branch: 'feature' }),
    /占用/,
  );
});
