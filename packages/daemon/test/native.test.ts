import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, realpathSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeRequest, NativeResponse } from '@multiharness/protocol';
import { checkCodexMode, listGeminiProjects, parseGeminiList } from '../src/adapters/nativeAgent.js';
import { localModelProfile } from '../src/adapters/deepseek.js';
import { createDaemon } from '../src/index.js';

async function wait<T>(fn: () => T | undefined): Promise<T> {
  for (let n = 0; n < 200; n++) {
    const result = fn();
    if (result) return result;
    await delay(30);
  }
  throw new Error('Expected state not reached');
}

// An account-free ACP process with one tool approval. It also sends a foreign
// session's chunk so the test can detect a broken routing boundary.
function setupFixture(folder: string) {
  const entry = join(folder, 'agent.cjs');
  writeFileSync(entry, '#!/usr/bin/env node\n' + `
    if (process.argv.includes('--version')) { console.log('fake-dsh'); process.exit(0) }
    let turn
    const send = data => console.log(JSON.stringify({jsonrpc:'2.0',...data}))
    const text = (sessionId, value) => send({method:'session/update', params:{sessionId,
      update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:value}}}})
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params:p,result}=JSON.parse(line)
      if(id==='tool' && !method) {
        text(turn.sessionId,result.outcome.optionId==='once' ? 'approved output' : 'denied output')
        send({id:turn.id,result:{stopReason:'end_turn'}})
      } else if(method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{
        sessionCapabilities:{list:{},resume:{},close:{}}}}})
      else if(method==='session/list' && !('cwd' in p)) {
        const path = require('node:path')
        const root = process.cwd()
        const dirs = p.cursor === 'next' ? [path.join(root, 'nested')] : [
          root, root, 'relative', path.dirname(root), path.join(root,'gone'),
          path.join(root,'alias'), path.join(root,'outside'), path.join(root,'multiharness-agent-123456')]
        send({id,result:{sessions:dirs.map((cwd,n)=>({cwd,sessionId:'index-'+n,title:'private'})),
          nextCursor:p.cursor ? undefined : 'next'}})
      }
      else if(method==='session/list') send({id,result:{sessions:[
        {sessionId:'foreign',title:'wrong project',cwd:require('node:path').dirname(p.cwd)},
        {sessionId:'test-native',title:'fixture',cwd:p.cwd}]}})
      else if(method==='session/new'||method==='session/resume') send({id,result:{sessionId:'test-native',
        configOptions:[{id:'model',currentValue:JSON.stringify(['local','test'])}]}})
      else if(method==='session/prompt'){
        turn={id,sessionId:p.sessionId}
        text('other-session','MUST NOT LEAK')
        send({id:'tool',method:'session/request_permission',params:{sessionId:p.sessionId,
          toolCall:{toolCallId:'a',title:'test action'},options:[
            {kind:'allow_once',optionId:'once'},{kind:'reject_once',optionId:'no'}]}})
      } else if(id) send({id,result:{}})
    })
  `, { mode: 0o755 });
  if (process.platform !== 'win32') return entry;
  const cmd = join(folder, 'agent.cmd');
  writeFileSync(cmd, '@echo off\r\n"' + process.execPath + '" "' + entry + '" %*\r\n');
  return cmd;
}

test('Codex ACP requires a confirmed workspace mode with a human reviewer', () => {
  const configOptions = [{ id: 'mode', currentValue: 'workspace-write' }];
  checkCodexMode({ configOptions });
  checkCodexMode({ modes: { currentModeId: 'workspace-write' } });
  for (const currentModeId of ['agent', 'agent-full-access', undefined]) {
    assert.throws(() => checkCodexMode({ modes: { currentModeId } }), /人工审批/);
    assert.throws(() => checkCodexMode({ configOptions, modes: { currentModeId } }), /人工审批/);
  }
  assert.throws(() => checkCodexMode({}), /人工审批/);
});

test('DeepSeek desktop YAML is independent of indentation and never falls back on a broken profile', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-model-'));
  const env = { ...process.env };
  t.after(() => {
    for (const name of ['DSH_LOCAL_PATCH', 'DSH_HOME', 'DEEPSEEK_API_KEY']) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.DSH_LOCAL_PATCH;
  process.env.DSH_HOME = dir;
  process.env.DEEPSEEK_API_KEY = 'test-only';
  const folder = join(dir, 'profiles', 'desktop');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'cordis.patch.yml');
  const profile = [
    '- id: llm-pi-ai',
    '  config: { providers: { my-local: { baseURL: "http://127.0.0.1:18083/v1" } } }',
    '- id: agent-default-model',
    '  config: { model: test, provider: my-local }',
  ].join('\n');
  writeFileSync(file, profile);
  assert.deepEqual(localModelProfile(), { file, provider: 'my-local', model: 'test' });
  for (const invalid of ['[broken', profile.replace('127.0.0.1', 'localhost.invalid')]) {
    writeFileSync(file, invalid);
    assert.throws(localModelProfile, /DSH_LOCAL_PATCH/);
  }
});

test('Gemini discovery accepts only full native IDs', () => {
  const id = '01234567-0000-1111-aaab-123456789abc';
  const entries = parseGeminiList('1. wrong [12345678]\n 2. 项目 (today) [' + id + ']', '/project');
  assert.deepEqual(entries, [{ title: '项目 (today)', cwd: '/project', externalSessionId: id }]);
});

test('Gemini project hints tolerate missing and corrupt registries and return directory keys only', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mh-gemini-projects-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, process.env.SANDBOX === 'sandbox-exec' ? '.cache' : '', '.gemini');
  mkdirSync(config, { recursive: true });
  const registry = join(config, 'projects.json');
  assert.deepEqual(await listGeminiProjects(home), []);
  writeFileSync(registry, '{bad');
  assert.deepEqual(await listGeminiProjects(home), []);
  writeFileSync(registry, JSON.stringify({ projects: {
    [home]: 'project-123', relative: 'ignore', [config]: { chat: 'private' },
  } }));
  assert.deepEqual(await listGeminiProjects(home), [home]);
});

test('remote ACP session: approved dispatch, permission gate, release, scoped discovery and takeover', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mh-acp-')));
  const cwd = join(dir, 'chosen');
  mkdirSync(cwd);
  mkdirSync(join(cwd, 'nested'));
  mkdirSync(join(cwd, 'multiharness-agent-123456'));
  symlinkSync(cwd, join(cwd, 'alias'), 'junction');
  symlinkSync(dir, join(cwd, 'outside'), 'junction');
  const oldEnv = { ...process.env };
  process.env.DSH_BIN = setupFixture(dir);
  process.env.DSH_LOCAL_PATCH = join(dir, 'fake.yml');
  writeFileSync(process.env.DSH_LOCAL_PATCH, JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'local', model: 'test' } },
    { id: 'llm-pi-ai', config: { providers: { local: { baseURL: 'http://127.0.0.1:1234/' } } } },
  ]));
  const common = { port: 0, host: '127.0.0.1', token: 'only-test', nativeRoot: cwd, nativeCwd: cwd };
  const hub = await createDaemon({ ...common, hostId: 'mac', desktop: true, dataDir: join(dir, 'hub') }, [],
    async () => ({ kind: 'agent', harness: 'deepseek', hostId: 'bbk', prompt: 'Draft', message: 'Plan', mode: 'native' }));
  const spoke = await createDaemon({ ...common, hostId: 'bbk', dataDir: join(dir, 'spoke'),
    hubUrl: 'ws://127.0.0.1:' + hub.port + '/ws/daemon' }, []);
  t.after(async () => {
    await spoke.close();
    await hub.close();
    for (const name of ['DSH_BIN', 'DSH_LOCAL_PATCH']) {
      if (name in oldEnv) process.env[name] = oldEnv[name];
      else delete process.env[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (path: string, body: object, ok = true) => {
    const res = await fetch('http://127.0.0.1:' + hub.port + '/api/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const response = await res.json();
    assert.equal(res.ok, ok, JSON.stringify(response));
    return response;
  };
  const native = (options: Partial<NativeRequest>, ok = true): Promise<NativeResponse> =>
    call('native', { hostId: 'bbk', harness: 'deepseek', cwd, ...options }, ok);
  const decide = async (id: string, decision: 'approve' | 'deny') => {
    const a = await wait(() => hub.store.listApprovals().find(a => a.sessionId === id && a.state === 'pending'));
    await call('approvals/' + a.id + '/resolve', { decision });
    return a;
  };
  await wait(() => hub.wsHub!.hasSpoke('bbk'));
  // Cross-project discovery is directory-only, canonical and host scoped. It
  // does not import sessions or grant the ability to read any conversation.
  assert.deepEqual(await native({ action: 'projects' }), { projectDirs: [cwd], nextCursor: 'next' });
  assert.deepEqual(await native({ action: 'projects', cursor: 'next' }), { projectDirs: [join(cwd, 'nested')] });
  await native({ action: 'projects', cwd: dir }, false);
  await native({ action: 'projects', cursor: 'x'.repeat(4097) }, false);
  await native({ action: 'preview', externalSessionId: 'index-0' }, false);
  await native({ action: 'takeover', externalSessionId: 'index-0' }, false);
  assert.equal(spoke.store.listSessions().length, 0);
  const { job } = await call('jobs', { requestId: 'a', assistant: 'deepseek', mode: 'native', goal: 'Draft' });
  await decide(job.id, 'approve');
  const row = await wait(() => hub.store.listSessions().find(s => s.taskId === job.id));
  const { sessionId } = row;
  const tool = await decide(sessionId, 'approve');
  assert.equal(tool.title, 'test action');
  assert.equal(tool.risk, 'high');
  const result = await wait(() => hub.store.getJob(job.id)?.result);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.output, 'approved output');
  const current = await native({ action: 'refresh', sessionId });
  assert.deepEqual(current.messages?.map(m => m.text), ['Draft', 'approved output']);
  assert.equal(current.session?.externalSessionId, 'test-native');
  await native({ action: 'refresh', sessionId, externalSessionId: 'wrong' }, false);
  await native({ action: 'list', cwd: dir }, false);
  const released = await native({ action: 'release', sessionId });
  assert.equal(released.session?.native?.state, 'readonly');
  const prompt = { requestId: 'b', prompt: 'Follow up' };
  const path = 'sessions/' + sessionId + '/prompt';
  await call(path, prompt, false);
  const list = await native({ action: 'list' });
  assert.deepEqual(list.entries?.map(s => s.externalSessionId), ['test-native']);
  await native({ action: 'takeover', externalSessionId: 'foreign' }, false);
  const resumed = await native({ action: 'takeover', externalSessionId: 'test-native' });
  assert.equal(resumed.session?.sessionId, sessionId);
  assert.equal(resumed.session?.native?.state, 'managed');
  await call(path, prompt);
  await call(path, prompt);
  await call(path, { ...prompt, prompt: 'Changed' }, false);
  await native({ action: 'release', sessionId }, false);
  await decide(sessionId, 'deny');
  await wait(() => hub.store.getSession(sessionId)?.status === 'failed');
  assert.equal(hub.store.listApprovals().length, 3);
  assert.doesNotMatch(JSON.stringify(hub.store.listSessionEvents(sessionId)), /MUST NOT LEAK/);
  const request = { action: 'create' as const, requestId: 'same', prompt: 'New' };
  const created = await native(request);
  assert.equal((await native(request)).session?.sessionId, created.session?.sessionId);
  await native({ ...request, prompt: 'different' }, false);
  await decide(created.session!.sessionId, 'deny');
  assert.equal(spoke.store.getSession(created.session!.sessionId)?.externalSessionId, undefined);
});
