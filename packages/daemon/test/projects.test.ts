import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  directoryKey, type DetectedHarness, type HostInfo, type ProjectDirectory,
  type ProjectGroup, type ProjectResponse, type SessionSummary,
} from '@multiharness/protocol';
import {
  collectProjects, here, projectRows, sourcesFor, uniqueDirs, type Discovered,
} from '../../../apps/mobile-pwa/src/lib/projects.js';

const mac = { hostId: 'mac', cwd: '/work/example' };
const bbk = { hostId: 'bbk', cwd: 'C:\\Work\\example' };
const windowsAlias = here(bbk, 'c:/work/EXAMPLE/');
const group: ProjectGroup = { id: 'linked', revision: 1, name: 'Training', members: [mac, bbk] };
const branchDir = here(mac, '/trees/review');
const repo: ProjectResponse = {
  git: true, root: mac.cwd, cwd: mac.cwd, branch: 'main', branches: [],
  worktrees: [
    { path: mac.cwd, branch: 'main', dirty: false, commit: 'a', locked: false, managed: false },
    { path: branchDir.cwd, branch: 'review', dirty: true, commit: 'b', locked: false, managed: true },
  ],
};

function session(d: ProjectDirectory, sessionId: string, fields: Partial<SessionSummary> = {}): SessionSummary {
  const address = { hostId: d.hostId, sessionId, harness: fields.harness ?? 'codex' };
  return {
    ...d, ...address, address, title: sessionId, status: 'idle', requireApprovalBeforeApply: true,
    promptTokens: 0, completionTokens: 0, totalTokens: 0, createdAt: '', updatedAt: '', ...fields,
  };
}

function entry(d: ProjectDirectory, title: string, fields: Partial<Discovered> = {}): Discovered {
  return { ...d, title, harness: 'codex', externalSessionId: 'thread', ...fields };
}

test('only explicit links unite equal project names across devices, preserving POSIX case and Windows aliases', () => {
  const other = here(mac, '/other/example');
  const differentCase = here(mac, '/work/Example');
  const dirs = uniqueDirs([other, mac, bbk, windowsAlias, differentCase, here(mac, mac.cwd + '/')]);
  assert.equal(dirs.length, 4);
  const unlinked = collectProjects(dirs, [], [], new Map());
  assert.equal(unlinked.length, 4);
  assert.equal(new Set(unlinked.map(p => p.key)).size, 4);
  const linked = collectProjects(dirs, [group], [], new Map());
  assert.equal(linked.length, 3);
  assert.equal(linked[0].name, group.name);
  assert.equal(linked[0].key, group.id);
  assert.deepEqual(linked[0].members.map(directoryKey), group.members.map(directoryKey));
  assert.deepEqual(linked.slice(1).map(p => p.key), [other, differentCase].map(directoryKey));
});

test('Git inspection unites nested directories and worktrees while each session stays in its own checkout', () => {
  const sub = here(mac, mac.cwd + '/api');
  const child = here(branchDir, branchDir.cwd + '/ui');
  const sibling = here(mac, mac.cwd + '/api-elsewhere');
  const sessions = [session(sub, 'api'), session(mac, 'review', { worktreePath: branchDir.cwd, branchName: 'old' })];
  const projects = collectProjects([sub, child, bbk], [group], sessions, new Map([
    [directoryKey(sub), { info: repo }],
    [directoryKey(child), { info: { ...repo, cwd: branchDir.cwd, branch: 'review' } }],
  ]));
  assert.equal(projects.length, 1);
  const [project] = projects;
  assert.deepEqual(project.members, [mac, bbk]);
  assert.equal(project.checkouts.length, 3);
  const [main, review] = project.checkouts;
  assert.deepEqual(main.dirs, [mac, sub]);
  assert.deepEqual(review.dirs, [branchDir, child]);
  assert.equal(review.tree?.dirty, true);
  assert.equal(review.branch, 'review');
  const entries = [entry(sub, 'API history'), entry(child, 'UI history'), entry(sibling, 'outside')];
  assert.deepEqual(projectRows([main], sessions, entries).map(r => r.title), ['API history', 'api']);
  assert.deepEqual(projectRows([review], sessions, entries).map(r => [r.title, r.cwd]),
    [['UI history', child.cwd], ['review', branchDir.cwd]]);
});

test('offline CLI isolation paths retain their branch even if discovered before the main directory', () => {
  const sessions = [session(mac, 'cli', { worktreePath: branchDir.cwd, branchName: 'topic' })];
  const projects = collectProjects([branchDir, mac], [], sessions, new Map());
  assert.equal(projects.length, 1);
  assert.equal(projects[0].checkouts.length, 2);
  const [row] = projectRows(projects[0].checkouts, sessions, []);
  assert.equal(row.checkout.cwd, branchDir.cwd);
  assert.equal(row.checkout.branch, 'topic');
  assert.equal(row.type, 'CLI');
});

test('bound native and gateway records replace matching discoveries without hiding another source or host', () => {
  const [project] = collectProjects([mac, bbk], [group], [], new Map());
  const bridge = { harness: 'harness_remote', remoteAgentId: 'gateway-1' } as const;
  const sessions = [
    session(mac, 'bound', { externalSessionId: 'thread', native: { state: 'readonly' }, updatedAt: '2026-06-02' }),
    session(bbk, 'attached', { ...bridge, externalSessionId: 'thread', updatedAt: '2026-06-01' }),
    session(mac, 'cli'), session(bbk, 'cli'), session(mac, 'cli', { harness: 'gemini' }),
    session(here(mac, '/foreign'), 'foreign'),
  ];
  const rows = projectRows(project.checkouts, sessions, [
    entry(mac, 'duplicate'), entry(mac, 'duplicate page'), entry(windowsAlias, 'duplicate gateway', bridge),
    entry(bbk, 'second computer'), entry(mac, 'Gemini', { harness: 'gemini' }),
    entry(bbk, 'second gateway', { ...bridge, remoteAgentId: 'gateway-2', updatedAt: '2026-06-03' }),
    entry(mac, 'same gateway, different host', bridge), entry(here(mac, '/foreign'), 'foreign'),
  ]);
  assert.equal(new Set(rows.map(r => r.key)).size, 9);
  assert.deepEqual(rows.slice(0, 3).map(r => [r.title, r.type]),
    [['second gateway', '网关'], ['bound', '原生'], ['attached', '网关']]);
  assert.equal(rows[1].session, sessions[0]);
  assert.equal(rows[2].session, sessions[1]);
  assert.deepEqual(rows.slice(3).map(r => r.title), ['second computer', 'Gemini', 'same gateway, different host', 'cli', 'cli', 'cli']);
});

test('discovery queries each online directory and enabled source once', () => {
  const harness = (kind: DetectedHarness['kind'], acp: boolean): DetectedHarness => ({
    kind, displayName: kind, available: true, acp,
    capabilities: { streamingJson: true, resumeSession: true, worktreeSupport: true, interactiveApproval: false },
  });
  const host: HostInfo = {
    hostId: mac.hostId, name: 'Mac', online: true, mode: 'hub', platform: 'darwin', arch: 'arm64', addresses: [], lastSeenAt: '',
    harnesses: [harness('codex', true), harness('deepseek', true), harness('gemini', false), harness('simulator', false)],
    harnessRemoteAgents: ['a', 'b'].map(id => ({ id, label: id, backend: 'codex', state: 'ready' })),
  };
  const [project] = collectProjects([mac, bbk], [group], [], new Map());
  const sources = sourcesFor([host, { ...host, hostId: bbk.hostId, online: false }], [...project.checkouts, project.checkouts[0]]);
  assert.deepEqual(sources, [
    { ...mac, harness: 'codex' }, { ...mac, harness: 'deepseek' },
    { ...mac, harness: 'harness_remote', remoteAgentId: 'a' }, { ...mac, harness: 'harness_remote', remoteAgentId: 'b' },
  ]);
});
