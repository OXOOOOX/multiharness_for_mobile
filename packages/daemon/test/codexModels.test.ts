import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CodexAdapter } from '../src/adapters/codex.js';
import { codexAssistantArgs, discoverCodexModels } from '../src/adapters/codexModels.js';

// Keep both the catalog and CLI local to this test. Model discovery must never
// need an interactive session, account or inference request.
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'mh-codex-models-'));
  const js = join(home, 'cli.cjs');
  const bin = process.platform === 'win32' ? join(home, 'cli.cmd') : js;
  const log = join(home, 'commands.log');
  const cache = join(home, 'models_cache.json');
  const env = { CODEX_BIN: bin, CODEX_HOME: home, MULTIHARNESS_TOKEN: 'private' };
  const prev = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
    rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  writeFileSync(js, '#!/usr/bin/env node\n' + `
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    const assert = require('node:assert/strict')
    assert(!process.env.MULTIHARNESS_TOKEN)
    fs.appendFileSync(require('node:path').join(__dirname, 'commands.log'), args[0] + '\\n')
    if (args[0] === 'app-server') {
      const send = row => console.log(JSON.stringify(row))
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const req=JSON.parse(line)
        if (req.method === 'initialize') {
          send({id:req.id,result:{}})
          send({method:'remoteControl/status/changed',params:{}})
        } else if (req.method === 'model/list') {
          assert.equal(req.params.includeHidden,false)
          const first = {id:'first',model:'m1',displayName:'First',defaultReasoningEffort:'low',
            supportedReasoningEfforts:[{reasoningEffort:'low'}]}
          send({id:req.id,result:{data:[first,{model:'hidden',hidden:true},
            {model:'m2',isDefault:true}],nextCursor:null}})
        } else assert.equal(req.method, 'initialized')
      })
    } else {
      assert.equal(args[0],'exec')
      assert.equal(args[args.indexOf('-m') + 1], 'm2')
      for (const opt of ['--ephemeral','--ignore-user-config','read-only','model_reasoning_effort=max'])
        assert(args.includes(opt))
      assert.equal(fs.readFileSync(0,'utf8'), 'stdin only')
      assert(!args.includes('stdin only'))
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}))
    }
  `, { mode: 0o700 });
  if (process.platform === 'win32') {
    writeFileSync(bin, '@echo off\r\n"' + process.execPath + '" "' + js + '" %*\r\n');
  }
  return { home, bin, log, cache };
}

test('Codex selects advertised single-turn levels and passes explicit choices to ephemeral exec', async t => {
  const { home, bin, log, cache } = fixture(t);
  const row = {
    slug: 'm2', display_name: 'Model 2', supported_in_api: true, visibility: 'list', priority: 1,
    default_reasoning_level: 'medium', instructions: 'private',
    supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'low', 'x y']
      .map(effort => ({ effort })),
  };
  writeFileSync(cache, JSON.stringify({ identity: 'private', models: [
    { ...row, slug: 'hidden', visibility: 'hide' }, { ...row, slug: 'unsupported', supported_in_api: false },
    { ...row, slug: '--not-a-model' }, { ...row, slug: 'test\nsecond' },
    { slug: 'm1', visibility: 'list', priority: 2 }, row, row,
  ] }));
  assert.deepEqual(await discoverCodexModels(bin), [
    { id: 'm2', label: 'Model 2', isDefault: true, defaultThinking: 'medium', thinking: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'm1', thinking: [] },
  ]);
  assert.deepEqual(await codexAssistantArgs(bin), []);
  assert.deepEqual(await codexAssistantArgs(bin, 'm1'), ['-m', 'm1']);
  await assert.rejects(codexAssistantArgs(bin, undefined, 'high'), /模型/);
  await assert.rejects(codexAssistantArgs(bin, 'hidden'), /模型/);
  await assert.rejects(codexAssistantArgs(bin, 'm2', 'persistent'), /推理强度/);
  await assert.rejects(codexAssistantArgs(bin, 'm1', 'high'), /推理强度/);
  const result = await new CodexAdapter().runTurn({
    sessionId: 'job', hostId: 'mac', cwd: home, prompt: 'stdin only',
    readOnly: true, model: 'm2', thinking: 'max', signal: AbortSignal.timeout(5000),
    emit() {}, setExternalSessionId() {}, requestApproval: async () => ({ decision: 'deny' }),
  });
  assert.equal(result.finalText, 'ok');
  assert.equal(readFileSync(log, 'utf8'), 'exec\n');
});

test('Codex model/list fallback deduplicates concurrent reads and yields to a fresh cache', async t => {
  const { bin, log, cache } = fixture(t);
  writeFileSync(cache, '{"identity":"private",');
  const list = () => discoverCodexModels(bin);
  const [first, second] = await Promise.all([list(), list()]);
  assert.deepEqual(first, [
    { id: 'm1', label: 'First', defaultThinking: 'low', thinking: ['low'] },
    { id: 'm2', isDefault: true, thinking: [] },
  ]);
  assert.deepEqual(second, first);
  assert.deepEqual(await list(), first);
  assert.equal(readFileSync(log, 'utf8'), 'app-server\n');
  writeFileSync(cache, JSON.stringify({ models: [{ slug: 'new-model', visibility: 'list' }] }));
  assert.deepEqual(await list(), [{ id: 'new-model', isDefault: true, thinking: [] }]);
});
