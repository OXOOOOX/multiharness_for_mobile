import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  directoryKey, projectSessionKey, type HostInfo, type ProjectDirectory, type ProjectResponse, type SessionSummary,
} from '@multiharness/protocol';
import { observeProject, type ObservationDeps } from '../src/runtime/botObservation.js';

const mac = { hostId: 'mac', cwd: '/Users/example/repo' };
const win = { hostId: 'bbk', cwd: 'D:\\Code\\Repo' };
const winAlias = { hostId: 'bbk', cwd: 'd:/code/repo/' };
const sibling = { ...mac, cwd: '/Users/example/sibling' };
const now = '2026-03-01T00:00:00.000Z';
const signal = new AbortController().signal;

function host(dir: ProjectDirectory): HostInfo {
  return {
    hostId: dir.hostId, name: dir.hostId, platform: dir.hostId === win.hostId ? 'win32' : 'darwin',
    online: true, arch: 'arm64', addresses: [], mode: 'spoke', lastSeenAt: now, harnesses: [],
  };
}

function inspect(dir: ProjectDirectory): ProjectResponse {
  return { git: true, cwd: dir.cwd, root: dir.cwd, branch: 'main', branches: [], worktrees: [
    { path: dir.cwd, branch: 'main', commit: 'deadbeef', dirty: true, locked: false, managed: false },
    { path: sibling.cwd, branch: 'SECRET-BRANCH', commit: 'ffff', dirty: true, locked: false, managed: false },
  ] };
}

function session(dir: ProjectDirectory, id: string, fields: Partial<SessionSummary> = {}): SessionSummary {
  const address = { hostId: dir.hostId, sessionId: id, harness: fields.harness ?? 'codex' };
  return {
    ...dir, ...address, address, title: id, createdAt: now, updatedAt: now, status: 'idle',
    requireApprovalBeforeApply: true, promptTokens: 1, completionTokens: 2, totalTokens: 3,
    lastMessagePreview: 'SECRET-MESSAGE', latestDiff: 'SECRET-DIFF', ...fields,
  };
}

function setup(): ObservationDeps {
  return {
    hosts: [host(mac), host(win)], sessions: [], project: async input => inspect(input),
    native: async () => ({ entries: [] }), bridge: async () => ({ entries: [] }),
  };
}

const available = {
  displayName: 'Agent', available: true, acp: true,
  capabilities: { interactiveApproval: true, streamingJson: true, worktreeSupport: true, resumeSession: true },
};

test('observations merge scoped metadata using the same identities as the project list', async () => {
  const deps = setup();
  deps.hosts[0].harnesses = [
    { ...available, kind: 'codex' }, { ...available, kind: 'codex' },
    { ...available, kind: 'gemini', available: false }, { ...available, kind: 'deepseek', acp: false },
  ];
  deps.hosts[1].harnessRemoteAgents = ['g1', 'g2'].map(id => ({ id, label: id, state: 'ready', backend: 'codex' }));
  const native = session(mac, 'approval', { native: { state: 'managed' }, externalSessionId: 'same', status: 'awaiting_approval' });
  const bridge = session(win, 'gateway', {
    harness: 'harness_remote', remoteAgentId: 'g1', externalSessionId: 'same', status: 'failed',
  });
  const cli = session(mac, 'cli', { externalSessionId: 'same', status: 'awaiting_input' });
  deps.sessions = [
    native, bridge, cli, session(mac, 'run1', { status: 'running' }), session(mac, 'run2', { status: 'running' }),
    session(mac, 'SECRET-ISOLATED', { worktreePath: sibling.cwd }),
    session(sibling, 'SECRET-SIBLING'), session(mac, 'SECRET-SPOOF', { address: bridge.address }),
    session({ ...mac, hostId: 'third' }, 'SECRET-HOST'),
  ];
  const requests: unknown[] = [];
  deps.project = async input => {
    requests.push(input);
    return inspect(input.hostId === 'bbk' ? winAlias : mac);
  };
  deps.native = async input => {
    requests.push(input);
    return {
      entries: [
        { cwd: mac.cwd, title: 'duplicate', externalSessionId: 'same' },
        { cwd: mac.cwd, title: 'unbound', externalSessionId: 'other' },
        { cwd: sibling.cwd, title: 'SECRET-ENTRY', externalSessionId: 'foreign' },
      ],
      nextCursor: 'no further queries', messages: [{ role: 'assistant', text: 'SECRET-PREVIEW' }],
    };
  };
  deps.bridge = async input => {
    requests.push(input);
    return { entries: [{ cwd: winAlias.cwd, title: input.remoteAgentId, externalSessionId: 'same' }] };
  };
  const result = await observeProject([mac, win, winAlias], deps, signal);
  assert.deepEqual(requests, [
    { ...mac, action: 'inspect' }, { ...winAlias, action: 'inspect' },
    { ...mac, harness: 'codex', action: 'list' },
    { ...winAlias, remoteAgentId: 'g1', action: 'list' }, { ...winAlias, remoteAgentId: 'g2', action: 'list' },
  ]);
  assert.equal(result.online, 2);
  assert.equal(result.branches.length, 2);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.tasks.map(r => r.title).sort(), ['approval', 'cli', 'g2', 'gateway', 'run1', 'run2', 'unbound']);
  assert.deepEqual(result.tasks.slice(0, 3).map(r => r.state), ['awaiting_approval', 'awaiting_input', 'failed']);
  assert.deepEqual(result.tips.filter(tip => tip.rowKey).map(tip => tip.rowKey), [
    JSON.stringify([directoryKey(mac), 'codex', '', 'same']), JSON.stringify(['mac', 'codex', 'cli']),
    JSON.stringify([directoryKey(win), 'harness_remote', 'g1', 'same']),
  ]);
  assert.equal(result.tips.filter(tip => tip.text.includes('多个 Agent')).length, 1);
  assert.equal(result.tips.filter(tip => tip.text.includes('未提交')).length, 2);
  assert.equal(projectSessionKey({ ...native, worktreePath: sibling.cwd }),
    JSON.stringify([directoryKey(sibling), 'codex', '', 'same']));
  assert.doesNotMatch(JSON.stringify(result), /SECRET|duplicate/);
});

test('offline, invalid and moved directories are excluded; individual source failures stay local', async () => {
  const deps = setup();
  deps.hosts[0].harnesses = [{ ...available, kind: 'codex' }, { ...available, kind: 'deepseek' }];
  const offline = { ...mac, hostId: 'offline' };
  deps.hosts.push({ ...host(offline), online: false });
  const relative = { ...win, cwd: 'D:relative' };
  deps.sessions = [session(offline, 'SECRET-OFFLINE'), session(win, 'SECRET-WINDOWS'), session(sibling, 'SECRET-FAILED')];
  const checked: string[] = [];
  deps.project = async input => {
    checked.push(input.cwd);
    if (input.cwd === sibling.cwd) throw new Error('SECRET-ERROR');
    if (input.hostId === win.hostId) return inspect({ ...win, cwd: 'D:\\Other' });
    return { git: false, root: mac.cwd, cwd: mac.cwd, branches: [], worktrees: [] };
  };
  deps.native = async input => {
    if (input.harness === 'codex') throw new Error('SECRET-ERROR');
    return { entries: [{ cwd: input.cwd, title: 'local result', externalSessionId: 'local' }] };
  };
  const result = await observeProject([mac, win, offline, relative, sibling], deps, signal);
  assert.deepEqual(checked.sort(), [mac.cwd, win.cwd, sibling.cwd].sort());
  assert.deepEqual(result.onlineMembers, [mac]);
  assert.equal(result.online, 1);
  assert.equal(result.warnings.length, 5);
  assert.deepEqual(result.branches, []);
  assert.deepEqual(result.tasks, [{ agent: 'deepseek', title: 'local result', state: '已发现' }]);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  const none = await observeProject([offline], deps, signal);
  assert.equal(none.online, 0);
  assert.deepEqual(none.tips, []);
});

test('fingerprint ignores timestamps, token counters and arrival order, but detects branch and status changes', async () => {
  const deps = setup();
  deps.sessions = [session(mac, 'alpha'), session(win, 'beta')];
  const first = await observeProject([mac, win], deps, signal);
  deps.sessions.reverse();
  deps.sessions[0].updatedAt = '2026-05-02T00:00:00Z';
  deps.sessions[1].totalTokens = 40;
  deps.hosts[0].lastSeenAt = '2026-06-01T00:00:00Z';
  assert.equal((await observeProject([winAlias, mac], deps, signal)).fingerprint, first.fingerprint);
  deps.sessions[1].status = 'failed';
  const changed = await observeProject([mac, win], deps, signal);
  assert.notEqual(changed.fingerprint, first.fingerprint);
  deps.project = async input => {
    const repo = inspect(input);
    repo.worktrees[0].commit = 'abcdef';
    return repo;
  };
  assert.notEqual((await observeProject([mac, win], deps, signal)).fingerprint, changed.fingerprint);
});

test('the model summary is bounded and prioritizes blocking sessions', async () => {
  const deps = setup();
  deps.sessions = Array.from({ length: 40 }, (_, i) => session(mac, 'a'.repeat(300) + i, { status: 'completed' }));
  deps.sessions.push(session(mac, 'blocking', { status: 'awaiting_approval' }));
  const result = await observeProject([mac], deps, signal);
  assert.equal(result.tasks.length, 12);
  assert.equal(result.tasks[0].title, 'blocking');
  assert.ok(result.tasks.every(task => task.title.length <= 240));
  assert.ok(result.tasks.every(task => Object.keys(task).sort().join(',') === 'agent,state,title'));
  await assert.rejects(observeProject(Array(9).fill(mac), deps, signal), /工作区/);
});

test('cancellation interrupts a pending observation and prevents queued requests', async () => {
  const deps = setup();
  const control = new AbortController();
  let calls = 0;
  deps.project = async () => {
    calls++;
    return new Promise(() => {});
  };
  await assert.rejects(observeProject([mac], deps, AbortSignal.abort()), /abort/i);
  assert.equal(calls, 0);
  const pending = observeProject(Array.from({ length: 8 }, (_, i) => ({ ...mac, cwd: mac.cwd + i })), deps, control.signal);
  control.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal(calls, 3);
});
