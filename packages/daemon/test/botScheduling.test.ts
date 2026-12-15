import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import type { BotConfig, HostInfo, ProjectBot } from '@multiharness/protocol';
import { ProjectBots } from '../src/runtime/projectBots.js';
import { suggestForBot } from '../src/runtime/suggestions.js';
import { SqliteStore } from '../src/store/sqliteStore.js';

const mac = { hostId: 'mac', cwd: '/private-work/project' };
const bbk = { hostId: 'bbk', cwd: 'D:\\private-work\\project' };
const hub: HostInfo = {
  hostId: mac.hostId, name: 'Mac', mode: 'hub', platform: 'darwin', arch: 'arm64', online: true,
  addresses: ['private-address'], lastSeenAt: '', harnessRemoteUrl: 'http://private-gateway',
  harnesses: [{
    kind: 'codex', displayName: 'Codex', available: true, binaryPath: '/private-bin/codex',
    capabilities: { interactiveApproval: true, streamingJson: true, worktreeSupport: true, resumeSession: true },
    assistantModels: [{ id: 'example', thinking: ['high'] }],
  }],
};
const config: BotConfig = {
  project: 'Example', name: '项目助理', members: [mac], mode: 'model', enabled: true,
  intervalMinutes: 15, assistant: 'codex', model: 'example', thinking: 'high',
  memory: '实验使用固定种子。', instructions: '关注测试结果。',
};
const interval = config.intervalMinutes * 60_000;
const reply = '{"suggestions":["检查数据集。"]}';

function delayedReply() {
  let resolve!: (response: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'mh-bots-'));
  let store = new SqliteStore(root);
  const fake = {
    now: Date.UTC(2026, 0, 1), fingerprint: 'first', online: true,
    observations: 0, goals: [] as string[], published: [] as ProjectBot[][],
    respond: async (_signal: AbortSignal): Promise<string> => reply,
  };
  const unused = async (): Promise<never> => { throw new Error('Unexpected device request'); };
  const create = () => new ProjectBots({
    store, hubHostId: hub.hostId, now: () => fake.now,
    hosts: () => [hub, { ...hub, hostId: bbk.hostId, platform: 'win32', mode: 'spoke' }],
    publish: bots => fake.published.push(bots),
    project: unused, native: unused, bridge: unused,
    observe: async members => {
      fake.observations++;
      const onlineMembers = fake.online ? members : [];
      return {
        online: onlineMembers.length, onlineMembers, fingerprint: fake.fingerprint, warnings: [],
        tasks: [{ title: '检查分支', agent: 'Codex', state: 'failed' }],
        branches: [{ name: 'main', dirty: false }],
        tips: members.map(dir => ({ ...dir, text: '查看失败原因', rowKey: 'private-session-' + dir.hostId })),
      };
    },
    suggest: (input, hosts, hubId, signal) => suggestForBot(input, hosts, hubId, signal, async args => {
      fake.goals.push(args.goal);
      return fake.respond(args.signal);
    }),
  });
  let bots = create();
  bots.start();
  t.after(async () => {
    await bots.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    fake, get bots() { return bots; },
    read: () => store.listBots()[0],
    save: (changes: Partial<BotConfig> = {}) =>
      bots.handle({ action: 'save', config: { ...config, ...changes } }).bots[0],
    step: async (ms = interval) => {
      fake.now += ms;
      bots.tick();
      await flush();
    },
    restart: async () => {
      await bots.close();
      store.close();
      store = new SqliteStore(root);
      bots = create();
      bots.start();
      await flush();
    },
  };
}

test('scheduled checks run immediately, survive restart and coalesce missed intervals without reusing model quota', async t => {
  const f = fixture(t);
  const { fake, read } = f;
  assert.equal(f.save().running, true);
  await flush();
  assert.equal(read().runs[0].trigger, 'schedule');
  assert.equal(read().runs[0].added, 2);
  assert.equal(read().tips.length, 2);
  assert.equal(fake.published.at(-1)?.[0].running, false);
  const due = fake.now + interval;
  assert.equal(Date.parse(read().nextRunAt!), due);
  await f.step(interval - 1);
  assert.equal(fake.observations, 1);
  fake.now += interval * 20;
  await f.restart();
  assert.equal(fake.observations, 2);
  assert.equal(read().runs[0].status, 'unchanged');
  assert.equal(Date.parse(read().nextRunAt!), fake.now + interval);
  assert.equal(fake.goals.length, 1);
  fake.fingerprint = 'second';
  await f.step();
  assert.equal(fake.observations, 3);
  assert.equal(fake.goals.length, 2);
  assert.equal(read().runs[0].added, 0);
  assert.equal(read().tips.length, 2);
  assert.equal(read().memory, config.memory);
});

test('disabled rules bot checks on demand without enabling a schedule or calling the model', async t => {
  const f = fixture(t);
  const { id, revision } = f.save({ enabled: false, mode: 'rules' });
  await f.step();
  assert.equal(f.fake.observations, 0);
  f.bots.handle({ action: 'run', id, revision });
  await flush();
  assert.equal(f.read().runs[0].trigger, 'manual');
  assert.equal(f.read().tips[0].source, 'rules');
  assert.equal(f.read().enabled, false);
  assert.equal(f.read().nextRunAt, undefined);
  await f.restart();
  await f.step();
  assert.equal(f.fake.observations, 1);
  f.bots.handle({ action: 'resume', id, revision });
  await flush();
  assert.equal(f.fake.observations, 2);
  assert.equal(f.fake.goals.length, 0);
});

test('feedback during generation survives completion, is remembered, and follows workspace scope', async t => {
  const f = fixture(t);
  const { id, revision } = f.save({ members: [mac, bbk] });
  await flush();
  const [first, second] = f.read().tips;
  assert.equal(second.hostId, bbk.hostId);
  f.bots.handle({ action: 'feedback', id, tipId: first.id, status: 'dismissed' });
  const pending = delayedReply();
  f.fake.respond = () => pending.promise;
  f.bots.handle({ action: 'run', id, revision });
  await flush();
  try {
    f.bots.handle({ action: 'feedback', id, tipId: second.id, status: 'done' });
  } finally { pending.resolve(reply); }
  await flush();
  assert.deepEqual(f.read().tips.map(tip => tip.status), ['dismissed', 'done', 'new']);
  assert.match(f.fake.goals[1], /dismissed/);
  assert.doesNotMatch(f.fake.goals.join(''), /private-/);
  f.bots.handle({ action: 'save', id, revision, config: { ...config, members: [bbk], memory: '只关注计算机上的训练。' } });
  await flush();
  assert.equal(f.read().tips.every(tip => tip.hostId === bbk.hostId), true);
  assert.equal(f.read().tips.find(tip => tip.id === second.id)?.status, 'done');
  const context = JSON.parse(f.fake.goals.at(-1)!.split('\n').at(-1)!);
  assert.equal(context.bot.memory, '只关注计算机上的训练。');
  assert.deepEqual(context.bot.history, [{ text: second.text, status: 'done' }]);
  assert.throws(() => f.bots.handle({ action: 'run', id, revision }), /已变化/);
  assert.throws(() => f.bots.handle({ action: 'feedback', id, tipId: first.id, status: 'new' }));
});

test('removing a secondary workspace forgets cross-workspace summaries anchored to the first workspace', async t => {
  const f = fixture(t);
  const { id, revision } = f.save({ members: [mac, bbk] });
  await flush();
  const summary = f.read().tips.find(t => t.source === 'model')!;
  assert.equal(summary.hostId, mac.hostId);
  f.fake.respond = async () => '{"suggestions":[]}';
  f.bots.handle({ action: 'save', id, revision, config });
  await flush();
  assert.deepEqual(f.read().tips.map(t => [t.hostId, t.source]), [[mac.hostId, 'rules']]);
  const context = JSON.parse(f.fake.goals.at(-1)!.split('\n').at(-1)!);
  assert.deepEqual(context.bot.history, [{ text: '查看失败原因', status: 'new' }]);
});

test('pause and delete cancel active work, reject concurrent runs, and discard late results', async t => {
  const f = fixture(t);
  const signals: AbortSignal[] = [];
  const pending = delayedReply();
  f.fake.respond = async signal => { signals.push(signal); return pending.promise; };
  const { id, revision } = f.save();
  await flush();
  let paused: ProjectBot;
  try {
    assert.ok(f.read().running);
    paused = f.bots.handle({ action: 'pause', id, revision }).bots[0];
  } finally { pending.resolve(reply); }
  await flush();
  assert.ok(signals[0].aborted);
  assert.equal(paused.enabled, false);
  assert.equal(f.read().runs[0].status, 'interrupted');
  assert.equal(f.read().runs[0].trigger, 'schedule');
  assert.equal(f.read().tips.length, 0);
  await f.step();
  assert.equal(f.fake.goals.length, 1);

  const late = delayedReply();
  f.fake.respond = async signal => { signals.push(signal); return late.promise; };
  const action = { action: 'run', id, revision: paused.revision } as const;
  f.bots.handle(action);
  await flush();
  try {
    assert.throws(() => f.bots.handle(action), /正在进行/);
    f.bots.handle({ ...action, action: 'delete' });
  } finally { late.resolve(reply); }
  await flush();
  assert.ok(signals[1].aborted);
  assert.equal(f.read(), undefined);
  await f.restart();
  assert.equal(f.read(), undefined);
});

test('restart records interrupted checks without replaying an in-flight request', async t => {
  const f = fixture(t);
  f.save();
  await f.restart();
  assert.equal(f.read().runs[0].status, 'interrupted');
  assert.equal(f.read().running, false);
  assert.equal(f.read().tips.length, 0);
  assert.equal(f.fake.goals.length, 0);
  await f.step();
  assert.equal(f.fake.goals.length, 1);
});

test('offline and failed checks are retried safely, without exposing provider errors or private credentials', async t => {
  const f = fixture(t);
  f.fake.online = false;
  const extras = { ...config, gatewayPassword: 'sensitive-password', pairingToken: 'sensitive-token' };
  f.save(extras);
  await flush();
  assert.equal(f.read().runs[0].status, 'offline');
  assert.equal(f.fake.goals.length, 0);
  f.fake.online = true;
  f.fake.respond = async () => { throw new Error('sensitive-provider-diagnostic'); };
  await f.step();
  assert.equal(f.read().runs[0].status, 'failed');
  assert.match(f.read().runs[0].summary, /模型分析失败/);
  assert.equal(f.read().tips[0].source, 'rules');
  assert.doesNotMatch(JSON.stringify(f.fake.published), /sensitive-/);
  assert.doesNotMatch(f.fake.goals.join(''), /sensitive-|private-/);
  f.fake.respond = async () => reply;
  await f.step();
  assert.equal(f.fake.goals.length, 2);
  assert.equal(f.read().runs[0].status, 'ok');
});

test('invalid bot configurations fail before registering a schedule', async t => {
  const f = fixture(t);
  for (const invalid of [
    { intervalMinutes: 1 }, { members: [bbk, { ...bbk, cwd: 'd:/private-work/PROJECT/' }] },
    { members: [{ ...mac, cwd: '../unknown' }] }, { members: [{ ...mac, hostId: 'unpaired' }] },
    { model: 'unavailable' }, { thinking: 'unavailable' },
  ]) assert.throws(() => f.save(invalid));
  await f.step();
  assert.equal(f.read(), undefined);
  assert.equal(f.fake.observations, 0);
});
