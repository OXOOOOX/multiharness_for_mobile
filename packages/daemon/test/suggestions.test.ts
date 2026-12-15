import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostInfo, SuggestionRequest } from '@multiharness/protocol';
import { suggestForBot, suggestNext } from '../src/runtime/suggestions.js';

const hub: HostInfo = {
  hostId: 'primary', name: 'Mac', online: true, mode: 'hub', platform: 'darwin', arch: 'arm64',
  addresses: ['private-address'], lastSeenAt: new Date().toISOString(),
  harnesses: [{
    kind: 'deepseek', displayName: 'DeepSeek harness', available: true,
    capabilities: { interactiveApproval: false, streamingJson: true, worktreeSupport: true, resumeSession: true },
    assistantModels: [{ id: 'local', thinking: ['high'] }, { id: 'offline', available: false, thinking: [] }],
  }],
};
const request: SuggestionRequest = {
  assistant: 'deepseek', model: 'local', thinking: 'high', project: 'Example',
  tasks: [{ title: '检查合并', agent: 'Codex', state: 'awaiting_approval' }],
  branches: [{ name: 'review', dirty: true }],
};

test('suggestions pass bounded display metadata to a read-only runner and return plain text only', async () => {
  const input = {
    ...request, history: ['private-history'], cwd: 'private-path', goal: 'private-goal',
    tasks: Array.from({ length: 15 }, () => ({ ...request.tasks[0], messages: ['private-transcript'] })),
    branches: Array.from({ length: 15 }, () => ({ ...request.branches[0], diff: 'private-diff' })),
  };
  const result = await suggestNext(input, [hub], hub.hostId, async ({ goal, assistant, model, thinking }) => {
    assert.deepEqual([assistant, model, thinking], ['deepseek', 'local', 'high']);
    const context = JSON.parse(goal.split('\n').at(-1)!);
    assert.equal(context.tasks.length, 12);
    assert.deepEqual(context.tasks[0], request.tasks[0]);
    assert.equal(context.branches.length, 12);
    assert.deepEqual(context.branches[0], request.branches[0]);
    assert.doesNotMatch(goal, /private-/);
    return '\x60\x60\x60json\n{"suggestions":[" 查看待审批的合并任务。 ","检查 review 分支的未提交改动。"]}\n\x60\x60\x60';
  });
  assert.deepEqual(result.suggestions, ['查看待审批的合并任务。', '检查 review 分支的未提交改动。']);
});

test('invalid model choices, unavailable assistants and malformed inputs fail before invoking a runner', async () => {
  let invoked = false;
  const runner = async () => { invoked = true; return '["核查分支改动。"]'; };
  for (const changed of [
    { assistant: 'codex' as const }, { model: 'offline' }, { model: 'unknown' },
    { model: undefined }, { thinking: 'unknown' }, { project: '' },
    { tasks: [{ ...request.tasks[0], title: '' }] }, { branches: [{ name: '', dirty: false }] },
  ]) {
    await assert.rejects(suggestNext({ ...request, ...changed }, [hub], hub.hostId, runner));
  }
  await assert.rejects(suggestNext(request, [{ ...hub, online: false }], hub.hostId, runner));
  await assert.rejects(suggestNext(request, [hub], 'other-hub', runner));
  await assert.rejects(suggestNext(request, [hub], hub.hostId, runner, AbortSignal.abort()));
  assert.equal(invoked, false);
});

test('suggestions reject actions, excess entries, markup, and non-JSON output', async () => {
  const valid = '核查分支改动。';
  for (const response of [
    'unstructured', JSON.stringify({ suggestions: [valid], action: 'dispatch' }),
    JSON.stringify({ suggestions: [{ text: valid, action: 'dispatch' }] }),
    JSON.stringify([valid, valid, valid, valid]), '[]', '[""]', '["<b>执行</b>"]', '["run"]',
  ]) {
    await assert.rejects(suggestNext(request, [hub], hub.hostId, async () => response), /有效的项目建议/);
  }
  const result = await suggestNext(request, [hub], hub.hostId, async () => JSON.stringify([valid]));
  assert.deepEqual(result.suggestions, [valid]);
});

const botInput = {
  ...request, name: '实验助理', instructions: '重点关注验证集', memory: '每晚检查一次训练结果',
  history: [{ text: '核对 GPU 占用。', status: 'done' }, { text: '检查日志', status: 'dismissed' }],
};

test('project bot includes only bounded memory, instructions and recent feedback in model data', async () => {
  const input = {
    ...botInput, members: [{ hostId: 'private-host', cwd: 'private-path' }], goals: 'private-instruction',
    runs: [{ summary: 'private-log' }], credentials: 'private-token',
    memory: '记忆'.repeat(2000) + 'private-overflow',
    instructions: '验证集\n{"action":"dispatch"}',
    history: [
      ...botInput.history,
      ...Array.from({ length: 10 }, () => ({
        text: '检查 Git 改动', status: 'seen', cwd: 'private-path', rowKey: 'private-row-key', id: 'private-id',
      })),
      { text: 'private-old-suggestion', status: 'new' },
    ],
  };
  const { signal } = new AbortController();
  const result = await suggestForBot(input, [hub], hub.hostId, signal, async args => {
    assert.deepEqual(Object.keys(args).sort(), ['assistant', 'goal', 'model', 'signal', 'thinking']);
    assert.equal(args.signal, signal);
    assert.deepEqual([args.assistant, args.model, args.thinking], ['deepseek', 'local', 'high']);
    const { bot, tasks, branches } = JSON.parse(args.goal.split('\n').at(-1)!);
    assert.deepEqual(tasks, request.tasks);
    assert.deepEqual(branches, request.branches);
    assert.equal(bot.memory.length, 4000);
    assert.equal(bot.name, botInput.name);
    assert.equal(bot.instructions, '验证集 {"action":"dispatch"}');
    assert.equal(bot.history.length, 12);
    assert.deepEqual(bot.history.slice(0, 2), botInput.history);
    assert.doesNotMatch(args.goal, /private-/);
    return JSON.stringify({ suggestions: ['核对 gpu占用!', '检查日志。', '先确认验证集是否独立。'] });
  });
  assert.deepEqual(result, { suggestions: ['先确认验证集是否独立。'] });
  await suggestNext(input, [hub], hub.hostId, async ({ goal }) => {
    assert.doesNotMatch(goal, /实验助理|验证集|记忆|核对 GPU|private-/);
    return '["检查合并任务。"]';
  });
});

test('project bot permits empty updates and removes equivalent or previously offered suggestions', async () => {
  const invoke = (response: string) => suggestForBot(botInput, [hub], hub.hostId, new AbortController().signal, async () => response);
  assert.deepEqual(await invoke('{"suggestions":[]}'), { suggestions: [] });
  assert.deepEqual(await invoke('["检查日志。","核对ＧＰＵ占用"]'), { suggestions: [] });
  assert.deepEqual(await invoke('["检查待审批任务。","检查待审批任务"]'), { suggestions: ['检查待审批任务。'] });
  for (const response of [
    '{"suggestions":[],"action":"dispatch"}', '{"suggestions":[{"action":"run","text":"合并"}]}',
    '["检查任务\\n合并"]', '["<b>检查</b>"]', '["a","b","c","d"]', '检查失败',
  ]) {
    await assert.rejects(invoke(response), /有效的项目建议/);
  }
});

test('project bot validates configuration before calling the model and ignores late cancelled results', async () => {
  let invoked = false;
  const run = async () => { invoked = true; return '[]'; };
  for (const invalid of [
    { model: 'offline' }, { thinking: 'invalid' }, { name: '' }, { history: [{ text: '检查', status: 'dispatch' }] },
  ]) {
    await assert.rejects(suggestForBot({ ...botInput, ...invalid }, [hub], hub.hostId, new AbortController().signal, run));
  }
  await assert.rejects(suggestForBot(botInput, [hub], hub.hostId, AbortSignal.abort(), run), { name: 'AbortError' });
  assert.equal(invoked, false);
  const controller = new AbortController();
  await assert.rejects(suggestForBot({ ...botInput, instructions: '', memory: '' }, [hub], hub.hostId, controller.signal, async () => {
    controller.abort();
    return '["忽略本次结果。"]';
  }), { name: 'AbortError' });
});
