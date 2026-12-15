import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverGeminiModels } from '../src/adapters/gemini.js';
import { runReadOnlyAgent } from '../src/runtime/assistant.js';

test('Gemini selects account model IDs and applies thinking only to a temporary planner project', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mh-gemini-cli-'));
  const file = join(root, 'gemini.cjs');
  const bin = process.platform === 'win32' ? join(root, 'gemini.cmd') : file;
  writeFileSync(file, `#!/usr/bin/env node
    const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
    const auth = fs.readFileSync(path.join(process.env.GEMINI_CLI_HOME, '.gemini', 'settings.json'), 'utf8');
    assert.equal(JSON.parse(auth).security.auth.selectedType, 'gemini-api-key');
    assert(!auth.includes(process.env.GEMINI_API_KEY));
    assert(!process.env.MULTIHARNESS_TOKEN);
    if (process.argv.includes('models')) {
      assert.deepEqual(process.argv.slice(2), ['models', '--output-format', 'json']);
      console.log(JSON.stringify([
        { modelId: 'auto', displayName: 'Auto' },
        { modelId: 'gemini-3.1-pro-preview-customtools', displayName: 'gemini-3.1-pro-preview' },
        { id: 'gemini-3.5-flash-lite' }, { id: 'gemini-2.5-pro' }, { id: '--unsafe' }, null
      ], null, 2));
    } else {
      assert.equal(process.env.GEMINI_CLI_TRUST_WORKSPACE, 'true');
      assert.equal(fs.readFileSync(0, 'utf8'), 'test');
      assert(process.argv.includes('--admin-policy'));
      const model = process.argv[process.argv.indexOf('-m') + 1];
      assert.equal(model, 'gemini-3.1-pro-preview-customtools');
      const config = JSON.parse(fs.readFileSync('.gemini/settings.json', 'utf8'));
      assert.deepEqual(config.modelConfigs.customOverrides, [{
        match: { model }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel: 'MEDIUM' } } }
      }]);
      console.log(JSON.stringify({ type: 'message', content: process.cwd() }));
    }
  `, { mode: 0o700 });
  if (file !== bin) writeFileSync(bin, '@"' + process.execPath + '" "' + file + '" %*\r\n');
  const env = { GEMINI_BIN: bin, GEMINI_API_KEY: 'only-test', GEMINI_CLI_HOME: root, MULTIHARNESS_TOKEN: 'test' };
  const original = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(env)) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
    rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const models = await discoverGeminiModels(bin);
  assert.equal(models.length, 4);
  assert.equal(models[0].isDefault, true);
  assert.deepEqual(models[0].thinking, []);
  assert.equal(models[1].label, 'gemini-3.1-pro-preview');
  assert.deepEqual(models[1].thinking, ['low', 'medium', 'high']);
  assert.deepEqual(models[2].thinking, ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(models[3].thinking, []);
  const run = (model: string, thinking: string) => runReadOnlyAgent({
    assistant: 'gemini', goal: 'test', signal: AbortSignal.timeout(5000), model, thinking,
  });
  const cwd = await run(models[1].id, 'medium');
  assert(!existsSync(cwd));
  assert(!existsSync(join(root, '.gemini')));
  await assert.rejects(run('auto', 'high'), /思考强度/);
  await assert.rejects(run(models[1].id, 'minimal'), /思考强度/);
});
