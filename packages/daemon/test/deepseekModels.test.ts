import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { discoverDeepSeekModels, selectedLocalModel } from '../src/adapters/deepseekModels.js';
import { runReadOnlyAgent } from '../src/runtime/assistant.js';

test('DSH discovers only configured local models, refreshes readiness, and applies Thinking for one turn', async t => {
  const paths: string[] = [];
  let online = true;
  const server = createServer((req, res) => {
    paths.push(req.url!);
    if (req.url === '/redirect/models') {
      res.writeHead(302, { location: '/do-not-follow' }).end();
      return;
    }
    if (req.url === '/other/models') {
      res.end(JSON.stringify({ data: [{ id: 'gemma' }] }));
      return;
    }
    res.end(JSON.stringify({ data: online ? [
      { id: 'Qwen/demo', reasoning: { thinks: true, efforts: ['low', 'high'], default: 'high' } },
      { id: 'unconfigured' },
    ] : [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = mkdtempSync(join(tmpdir(), 'mh-dsh-model-'));
  const bin = join(dir, 'agent.cjs');
  const patch = join(dir, 'desktop.yml');
  const env = { ...process.env };
  t.after(() => {
    for (const key of ['DSH_LOCAL_PATCH', 'DSH_HEADLESS_ARGS', 'DSH_BIN']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    server.close();
    rmSync(dir, { force: true, recursive: true });
  });
  process.env.DSH_LOCAL_PATCH = patch;
  process.env.DSH_BIN = bin;
  delete process.env.DSH_HEADLESS_ARGS;
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const config = JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'active', model: 'Qwen/demo', reasoningEffort: 'off' } },
    { id: 'llm-pi-ai', config: { providers: {
      active: { baseURL: endpoint + '/v1/', headers: { Authorization: 'secret' }, models: [
        { id: 'Qwen/demo', name: 'Qwen', reasoningEfforts: { off: 'none', low: 'low', high: 'high', xhigh: 'xhigh' } },
      ] },
      another: { baseURL: endpoint + '/other', models: [{ id: 'gemma' }, { id: 'missing' }] },
      remote: { baseURL: 'https://example.invalid/v1', models: [{ id: 'cloud' }] },
      redirect: { baseURL: endpoint + '/redirect', models: [{ id: 'listed' }] },
    } } },
  ]);
  writeFileSync(patch, config);
  const models = await discoverDeepSeekModels();
  assert.deepEqual(models.map(m => m.id), ['Qwen/demo', 'gemma', 'missing', 'listed']);
  assert.deepEqual(models[0].thinking, ['off', 'low', 'high']);
  assert.equal(models[0].defaultThinking, 'off');
  assert.equal(models[0].isDefault, true);
  assert.equal(models[1].available, true);
  assert.equal(models[2].available, false);
  assert.equal(models[3].available, undefined);
  assert.doesNotMatch(JSON.stringify(models), /secret|Authorization|127\.0\.0\.1|another/);
  assert.deepEqual(paths.sort(), ['/other/models', '/redirect/models', '/v1/models']);
  await assert.rejects(selectedLocalModel('Qwen/demo', 'xhigh'), /Thinking/);
  await assert.rejects(selectedLocalModel('cloud'), /离线/);
  await assert.rejects(selectedLocalModel('missing'), /离线/);
  writeFileSync(bin, `#!/usr/bin/env node
    const args = process.argv.slice(2)
    const patch = args[args.lastIndexOf('--patch') + 1]
    const config = JSON.parse(require('node:fs').readFileSync(patch,'utf8'))
    const choice = config.find(e => e.id === 'agent-default-model').config
    console.log(JSON.stringify({ type:'final', text:JSON.stringify(choice) }))
  `, { mode: 0o700 });
  if (process.platform === 'win32') {
    process.env.DSH_BIN = join(dir, 'agent.cmd');
    writeFileSync(process.env.DSH_BIN, '@"' + process.execPath + '" "' + bin + '" %*\r\n');
  }
  const run = async (model: string, thinking?: string) => JSON.parse(await runReadOnlyAgent({
    assistant: 'deepseek', goal: 'test', model, thinking, signal: AbortSignal.timeout(5000),
  }));
  assert.deepEqual(await run('Qwen/demo', 'low'), { provider: 'active', model: 'Qwen/demo', reasoningEffort: 'low' });
  assert.deepEqual(await run('gemma'), { provider: 'another', model: 'gemma' });
  assert.equal(readFileSync(patch, 'utf8'), config);
  online = false;
  assert.equal((await discoverDeepSeekModels())[0].available, false);
  await assert.rejects(run('Qwen/demo', 'low'), /离线/);
  online = true;
  assert.equal((await discoverDeepSeekModels())[0].available, true);
});
