import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import type { ClientInboundFrame, ProjectGroup, ProjectResponse, SystemSnapshot } from '@multiharness/protocol';
import { createDaemon, type RunningDaemon } from '../src/index.js';

const relay = { mode: 'hub-only', port: 0, host: '127.0.0.1', hostId: 'relay', token: 'project-test' } as const;

test('paired project routing keeps execution and busy checks on the spoke, project links on the hub', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mh-project-routing-')));
  const daemons: RunningDaemon[] = [];
  let client: WebSocket | undefined;
  t.after(async () => {
    client?.terminate();
    for (const daemon of daemons.reverse()) await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hub = await createDaemon({ ...relay, dataDir: join(dir, 'hub') }, []);
  daemons.push(hub);
  const members = ['mac', 'bbk'].map(hostId => ({ hostId, cwd: join(dir, hostId, 'example') }));
  for (const member of members) mkdirSync(join(member.cwd, 'src'), { recursive: true });
  const target = members[1];
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: target.cwd, encoding: 'utf8',
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'initial');
  git('branch', 'review');
  const ws = 'ws://127.0.0.1:' + hub.port;
  for (const { hostId, cwd } of members) {
    daemons.push(await createDaemon({
      mode: 'spoke', hostId, nativeCwd: cwd, nativeRoot: cwd, dataDir: join(dir, hostId, 'data'),
      hubUrl: ws + '/ws/daemon', token: relay.token,
    }, []));
  }
  await t.waitFor(() => assert.ok(members.every(m => hub.wsHub!.hasSpoke(m.hostId))), { timeout: 8000 });
  const base = 'http://127.0.0.1:' + hub.port + '/api/';
  const api = async (route: string, body?: object, expected = 200) => {
    const response = await fetch(base + route, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + relay.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };

  for (const route of ['project', 'project-groups', 'suggest', 'saved-suggestions', 'bots']) {
    const response = await fetch(base + route, { method: 'POST', body: '{}' });
    assert.equal(response.status, 401);
  }
  const snapshot: SystemSnapshot = await api('snapshot');
  for (const member of members) {
    assert.equal(snapshot.hosts.find(h => h.hostId === member.hostId)?.nativeCwd, member.cwd);
  }
  assert.deepEqual(snapshot.projectGroups, []);
  const saveTip = { action: 'save', item: { ...target, source: 'Git', text: '检查工作区改动。' } };
  const item = (await api('saved-suggestions', saveTip)).items[0];
  assert.deepEqual((await api('saved-suggestions', saveTip)).items, [item]);
  await api('saved-suggestions', { ...saveTip, item: { ...saveTip.item, hostId: 'unknown' } }, 400);
  assert.deepEqual((await api('snapshot')).savedSuggestions, [item]);
  await api('saved-suggestions', { action: 'remove', id: item.id });
  assert.deepEqual((await api('snapshot')).savedSuggestions, []);
  const inspect = { ...target, action: 'inspect' };
  const project: ProjectResponse = await api('project', inspect);
  assert.equal(project.root, target.cwd);
  assert.equal(project.branch, 'main');
  assert.equal(project.worktrees[0].dirty, false);
  assert.ok(project.branches.some(b => b.name === 'review' && !b.remote));
  for (const hostId of ['mac', 'relay', 'offline']) await api('project', { ...inspect, hostId }, 400);

  // A child directory with a pending approval blocks the whole checkout.
  const { session } = await api('sessions', {
    ...target, cwd: join(target.cwd, 'src'), harness: 'simulator', prompt: 'Test', requireApprovalBeforeApply: true,
  }, 201);
  await t.waitFor(() => assert.equal(hub.store.getSession(session.sessionId)?.status, 'awaiting_approval'), { timeout: 8000 });
  const change = { ...target, action: 'switch', branch: 'review' };
  assert.match((await api('project', change, 400)).error, /进行中的任务/);
  assert.equal(git('branch', '--show-current'), 'main');
  const approval = hub.store.listApprovals().find(a => a.sessionId === session.sessionId)!;
  await api('approvals/' + approval.id + '/resolve', { decision: 'deny' });
  await t.waitFor(() => assert.equal(hub.store.getSession(session.sessionId)?.status, 'completed'));
  assert.equal((await api('project', change)).branch, 'review');
  assert.equal(git('branch', '--show-current'), 'review');

  const updates: ProjectGroup[][] = [];
  const botUpdates: boolean[] = [];
  client = new WebSocket(ws + '/ws/client?token=' + relay.token);
  client.on('message', raw => {
    const frame: ClientInboundFrame = JSON.parse(raw.toString());
    if (frame.type === 'project_groups') updates.push(frame.groups);
    if (frame.type === 'bots' && frame.bots[0]) botUpdates.push(frame.bots[0].running);
  });
  await t.waitFor(() => assert.equal(client?.readyState, WebSocket.OPEN));
  // No connected browser needs to poll, and no project memory is copied to a worker.
  for (const worker of daemons.slice(1)) {
    worker.sessionManager.native!.handle = async request => {
      assert.equal(request.action, 'list');
      return { entries: [] };
    };
  }
  const bot = (await api('bots', { action: 'save', config: {
    name: 'Demo', project: 'Example', members, intervalMinutes: 240,
    mode: 'rules', enabled: true, memory: 'Hub only', instructions: '',
  } })).bots[0];
  assert.ok(bot.running);
  await t.waitFor(() => assert.equal(hub.store.getBot(bot.id)?.runs[0]?.status, 'ok'), { timeout: 8000 });
  const completed = (await api('snapshot')).bots[0];
  assert.equal(completed.memory, 'Hub only');
  assert.equal(completed.runs[0].trigger, 'schedule');
  assert.ok(completed.runs[0].summary.includes('2 个工作区'));
  await t.waitFor(() => assert.ok(botUpdates.includes(true) && botUpdates.at(-1) === false));
  for (const worker of daemons.slice(1)) assert.deepEqual(worker.store.listBots(), []);
  const pause = { action: 'pause', id: bot.id, revision: bot.revision };
  const paused = (await api('bots', pause)).bots[0];
  assert.equal(paused.enabled, false);
  await api('bots', pause, 400);
  await api('bots', { action: 'delete', id: bot.id, revision: paused.revision });
  assert.deepEqual((await api('snapshot')).bots, []);

  const save = { action: 'save', name: 'Example', members };
  const first: ProjectGroup = (await api('project-groups', save)).saved;
  assert.deepEqual(first.members, members);
  assert.equal(first.revision, 1);
  await api('project-groups', save, 400); // one physical directory cannot belong to two groups
  const edit = { ...save, id: first.id, revision: first.revision, name: 'Updated' };
  const second: ProjectGroup = (await api('project-groups', edit)).saved;
  assert.deepEqual(second, { ...first, name: edit.name, revision: 2 });
  const forget = { action: 'forget', id: first.id, revision: first.revision };
  await api('project-groups', edit, 400);
  await api('project-groups', forget, 400);
  assert.deepEqual((await api('snapshot')).projectGroups, [second]);
  for (const spoke of daemons.slice(1)) assert.deepEqual(spoke.store.listProjectGroups(), []);
  await api('project-groups', { ...forget, revision: second.revision });
  assert.deepEqual((await api('snapshot')).projectGroups, []);
  await t.waitFor(() => assert.deepEqual(updates, [[first], [second], []]));
  assert.equal((await api('project', inspect)).branch, 'review');
  assert.ok(hub.store.getSession(session.sessionId));

  // A CLI-isolated worktree has the same ownership and root checks as an interactive one.
  const isolated = (await api('sessions', {
    ...target, harness: 'simulator', useWorktree: true, prompt: 'Isolated', requireApprovalBeforeApply: true,
  }, 201)).session;
  const updated: ProjectResponse = await api('project', inspect);
  assert.ok(updated.worktrees.some(w => w.path === isolated.worktreePath && w.managed && w.branch === isolated.branchName));
  assert.match((await api('project', { ...target, action: 'remove', worktreePath: isolated.worktreePath }, 400)).error,
    /进行中的任务/);
});

test('project APIs require pairing even when the relay runs with --no-auth', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mh-unpaired-'));
  const hub = await createDaemon({ ...relay, dataDir, noAuth: true }, []);
  t.after(async () => {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  for (const route of ['project', 'project-groups', 'native', 'bridge-sessions', 'suggest', 'saved-suggestions', 'bots']) {
    const response = await fetch('http://127.0.0.1:' + hub.port + '/api/' + route, { method: 'POST', body: '{}' });
    assert.equal(response.status, 403);
  }
});
