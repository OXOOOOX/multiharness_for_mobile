import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import type { AssistantPlan, HostInfo, JobDispatch } from '@multiharness/protocol';
import { CodexAdapter } from '../src/adapters/codex.js';
import { ApprovalGate } from '../src/runtime/approvalGate.js';
import { parseAssistantPlan, runReadOnlyAgent } from '../src/runtime/assistant.js';
import { JobCoordinator } from '../src/runtime/jobCoordinator.js';
import { JobRunner } from '../src/runtime/jobRunner.js';
import { SqliteStore } from '../src/store/sqliteStore.js';

const host: HostInfo = {
  hostId: 'bbk', name: 'Windows', platform: 'win32', arch: 'x64',
  mode: 'spoke', addresses: [], online: true, lastSeenAt: new Date().toISOString(),
  nativeCwd: 'C:\\workspace', harnesses: [{
    kind: 'codex', displayName: 'Codex', available: true, acp: true,
    capabilities: { interactiveApproval: false, streamingJson: true, worktreeSupport: true, resumeSession: true },
  }],
};
const agent = {
  kind: 'agent', hostId: 'bbk', harness: 'codex', message: '交给 Codex', prompt: '设计测试方案',
} as const;
const native = { ...agent, mode: 'native' } as const;

test('planner may select ACP but cannot supply a path, session ID or unregistered mode', () => {
  const parse = (value: unknown, target: HostInfo = host) => parseAssistantPlan(JSON.stringify(value), [target]);
  assert.deepEqual(parse(native), native);
  assert.throws(() => parse({ ...native, cwd: host.nativeCwd }));
  assert.throws(() => parse({ ...agent, cwd: host.nativeCwd }));
  assert.throws(() => parse({ ...native, sessionId: 'existing' }));
  assert.throws(() => parse({ ...native, model: 'injected' }));
  assert.throws(() => parse({ ...agent, thinking: 'injected' }));
  assert.throws(() => parse({ ...native, mode: 'auto' }));
  const cliOnly = { ...host, harnesses: host.harnesses.map(h => ({ ...h, acp: false })) };
  assert.throws(() => parse(native, cliOnly));
  assert.deepEqual(parse(agent, cliOnly), agent);
});

test('only the hub planner receives its validated model and thinking, including on retry', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-planner-'));
  const store = new SqliteStore(dir);
  const approvals = new ApprovalGate(store);
  const hub: HostInfo = {
    ...host, hostId: 'mac', mode: 'hub', harnesses: [{
      ...host.harnesses[0], assistantModels: [
        { id: 'planner-a', thinking: ['low', 'high'], defaultThinking: 'low' },
        { id: 'planner-b', thinking: [], isDefault: true },
        { id: 'offline', thinking: ['high'], available: false },
      ],
    }],
  };
  const spoke = { ...host, harnesses: [{ ...host.harnesses[0], assistantModels: [{ id: 'remote', thinking: ['max'] }] }] };
  const contexts: [string | undefined, string | undefined][] = [];
  t.mock.method(CodexAdapter.prototype, 'runTurn', async (ctx: Parameters<CodexAdapter['runTurn']>[0]) => {
    contexts.push([ctx.model, ctx.thinking]);
    const finalText = ctx.prompt === agent.prompt ? 'worker output' : JSON.stringify(agent);
    return { finalText, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  });
  const coordinator = new JobCoordinator({
    hubHostId: 'mac', store, approvals, hosts: () => [spoke, hub], publish() {},
    dispatch: async ({ id, plan }) => {
      assert.deepEqual(plan, { ...agent, mode: 'background' });
      return runner.start({ id, plan });
    },
  });
  const runner = new JobRunner(spoke, store, execution => coordinator.accept(spoke.hostId, execution));
  t.after(async () => {
    await coordinator.close();
    await runner.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const input = { requestId: 'custom', assistant: 'codex', goal: '生成方案' } as const;
  for (const invalid of [
    { thinking: 'high' }, { model: 'planner-b', thinking: 'high' }, { model: 'remote' },
    { model: 'planner-a', thinking: 'max' }, { model: ' planner-a' }, { model: '' },
    { model: 'planner-a', thinking: '' }, { model: null }, { model: ['planner-a'] },
  ]) {
    assert.throws(() => coordinator.submit({ ...input, ...invalid } as typeof input), /模型/);
  }
  assert.equal(store.listJobs().length, 0);
  assert.throws(() => coordinator.submit({ ...input, model: 'offline', thinking: 'high' }), /离线/);
  const selected = { ...input, model: 'planner-a', thinking: 'high' };
  const custom = coordinator.submit(selected);
  await t.waitFor(() => assert.equal(custom.status, 'awaiting_approval'));
  approvals.resolve({ approvalId: custom.approvalId!, decision: 'approve' });
  await t.waitFor(() => assert.equal(store.getJob(custom.id)?.status, 'completed'));
  const saved = store.getJob(custom.id)!;
  assert.equal(saved.model, 'planner-a');
  assert.equal(saved.thinking, 'high');
  assert.deepEqual(coordinator.submit(selected), saved);
  assert.throws(() => coordinator.submit({ ...selected, thinking: 'low' }), /请求 ID/);
  assert.throws(() => coordinator.submit({ ...input, model: 'planner-b' }), /请求 ID/);
  const bare = coordinator.submit({ ...input, requestId: 'bare', model: 'planner-a' });
  await t.waitFor(() => assert.equal(bare.status, 'awaiting_approval'));
  approvals.resolve({ approvalId: bare.approvalId!, decision: 'deny' });
  const legacy = coordinator.submit({ ...input, requestId: 'defaults' });
  await t.waitFor(() => assert.equal(legacy.status, 'awaiting_approval'));
  approvals.resolve({ approvalId: legacy.approvalId!, decision: 'deny' });
  await flush();
  assert.equal('model' in store.getJob(legacy.id)!, false);
  assert.equal('thinking' in store.getJob(legacy.id)!, false);
  assert.deepEqual(contexts, [['planner-a', 'high'], [undefined, undefined], ['planner-a', undefined], [undefined, undefined]]);
  hub.harnesses[0].available = false;
  assert.throws(() => coordinator.submit({ ...selected, requestId: 'fresh' }), /不可用/);
  assert.deepEqual(coordinator.submit(selected), saved);
});

test('ACP dispatch binds permissions, user-selected mode and project to a durable session', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-routes-'));
  const store = new SqliteStore(dir);
  const approvals = new ApprovalGate(store);
  const calls: JobDispatch[] = [];
  let proposal: AssistantPlan = native;
  const coordinator = new JobCoordinator({
    hubHostId: 'mac', store, approvals,
    hosts: () => [{ ...host, hostId: 'mac', platform: 'darwin', mode: 'hub' }, host],
    publish() {}, plan: async () => proposal,
    dispatch: async ({ id, plan }) => {
      assert.ok(plan && plan.kind !== 'reply');
      return runner.start({ id, plan });
    },
  });
  const runner = new JobRunner(host, store, event => coordinator.accept('bbk', event), async dispatch => {
    calls.push(dispatch);
    const address = { hostId: 'bbk', harness: 'codex', sessionId: 'session-' + dispatch.id } as const;
    store.upsertSession({
      ...address, address, title: 'test', cwd: host.nativeCwd!, native: { state: 'managed' }, status: 'completed',
      requireApprovalBeforeApply: true, taskId: dispatch.id === 'job_wrong' ? 'other' : dispatch.id,
      createdAt: '', updatedAt: '', promptTokens: 0, completionTokens: 0, totalTokens: 0,
    });
    return { sessionId: address.sessionId, output: '方案已完成' };
  });
  t.after(async () => {
    await coordinator.close();
    await runner.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const input = { requestId: 'one', assistant: 'codex', goal: '设计方案', mode: 'auto' } as const;
  const job = coordinator.submit(input);
  await flush();
  assert.equal(job.status, 'awaiting_approval');
  assert.deepEqual(job.plan, { ...native, cwd: host.nativeCwd });
  const approval = store.getApproval(job.approvalId!)!;
  assert.equal(approval.risk, 'high');
  assert.equal(approval.description, agent.prompt);
  assert.match(approval.commandOrAction, /codex.*ACP.*C:\\workspace.*bbk/);
  assert.equal(calls.length, 0);
  approvals.resolve({ approvalId: approval.id, decision: 'approve' });
  await flush();
  const completed = coordinator.submit(input);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.result?.sessionId, 'session-job_one');
  assert.equal(completed.result?.output, '方案已完成');
  assert.deepEqual(calls, [{ id: job.id, plan: job.plan }]);
  assert.deepEqual(runner.start(calls[0]).result, completed.result);
  assert.throws(() => coordinator.submit({ ...input, mode: 'background' }), /请求 ID/);
  assert.throws(() => coordinator.submit({ ...input, cwd: 'C:\\another' }), /请求 ID/);
  assert.throws(() => runner.start({ id: 'job_a', plan: { ...native, cwd: '/tmp' } }));
  assert.throws(() => runner.start({ id: 'job_a', plan: { ...agent, cwd: host.nativeCwd } }));

  for (const bad of [
    { requestId: 'conflict', mode: 'background' as const },
    { requestId: 'invalid', cwd: 'C:relative' },
  ]) {
    const failed = coordinator.submit({ ...input, ...bad });
    await flush();
    assert.equal(failed.status, 'failed');
    assert.equal(failed.approvalId, undefined);
  }
  const wrong = coordinator.submit({ ...input, requestId: 'wrong' });
  await flush();
  approvals.resolve({ approvalId: wrong.approvalId!, decision: 'approve' });
  await flush();
  assert.equal(store.getJob(wrong.id)?.status, 'failed');
  proposal = agent;
  const explicit = coordinator.submit({ ...input, requestId: 'explicit', mode: 'native', cwd: 'D:\\project' });
  await flush();
  assert.deepEqual(explicit.plan, { ...native, cwd: 'D:\\project' });
  approvals.resolve({ approvalId: explicit.approvalId!, decision: 'deny' });
  await flush();
  assert.equal(explicit.status, 'denied');
  proposal = { kind: 'train-smoke', hostId: 'bbk', message: 'sample' };
  const downgrade = coordinator.submit({ ...input, requestId: 'forced', mode: 'native' });
  await flush();
  assert.equal(downgrade.status, 'failed');
  assert.equal(calls.length, 2);
});

test('background CLIs receive stdin in private projects and clean up their history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-isolation-'));
  const fixture = join(dir, 'fixture.cjs');
  const exe = process.platform === 'win32' ? join(dir, 'wrapper.cmd') : fixture;
  writeFileSync(fixture, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');",
    "assert.equal(fs.readFileSync(0, 'utf8').trim(), 'stdin text');",
    "assert(!process.argv.includes('stdin text'));",
    "assert(!process.env.MULTIHARNESS_TOKEN);",
    "if (process.argv.includes('headless')) {",
    "  assert(!process.env.DEEPSEEK_API_KEY);",
    "  assert(process.argv.includes(process.env.DSH_LOCAL_PATCH));",
    "  assert(process.argv.includes('read-only'));",
    "  assert.equal(fs.realpathSync(path.dirname(process.env.DSH_HOME)), process.cwd());",
    "  console.log(JSON.stringify({ type: 'final', text: process.cwd() }));",
    "} else {",
    "  assert(process.argv.includes('--admin-policy'));",
    "  assert.equal(fs.realpathSync(path.dirname(process.env.GEMINI_CLI_HOME)), process.cwd());",
    "  console.log(JSON.stringify({ type: 'message', content: process.cwd() }));",
    "}",
  ].join('\n'), { mode: 0o700 });
  if (process.platform === 'win32') writeFileSync(exe, '@"' + process.execPath + '" "' + fixture + '" %*\r\n');
  const patch = join(dir, 'local.yml');
  writeFileSync(patch, JSON.stringify([
    { id: 'llm-pi-ai', config: { providers: { test: { baseURL: 'http://localhost:1234/v1' } } } },
    { id: 'agent-default-model', config: { provider: 'test', model: 'fixture' } },
  ]));
  const env: NodeJS.ProcessEnv = {
    DSH_BIN: exe, DSH_HOME: dir, DSH_HEADLESS_ARGS: '', DSH_LOCAL_PATCH: patch, GEMINI_BIN: exe,
    GEMINI_CLI_HOME: dir, GEMINI_API_KEY: 'test', DEEPSEEK_API_KEY: 'must-not-forward', MULTIHARNESS_TOKEN: 'secret',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const run = (assistant: 'deepseek' | 'gemini') => runReadOnlyAgent({
    assistant, goal: 'stdin text', signal: AbortSignal.timeout(5000),
  });
  const [a, b] = await Promise.all([run('deepseek'), run('gemini')]);
  assert.notEqual(a, b);
  assert.ok(!existsSync(a) && !existsSync(b));
  rmSync(patch);
  await assert.rejects(run('deepseek'), /DSH_LOCAL_PATCH/);
});
