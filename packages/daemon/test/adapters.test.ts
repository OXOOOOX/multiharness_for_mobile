import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { CodexAdapter } from '../src/adapters/codex.js';
import { DeepSeekAdapter } from '../src/adapters/deepseek.js';
import { GeminiAdapter } from '../src/adapters/gemini.js';
import { HarnessRemoteAdapter } from '../src/adapters/harnessRemote.js';
import { AdapterRegistry } from '../src/adapters/registry.js';

test('CodexAdapter parses JSONL item and error lines', () => {
  const adapter = new CodexAdapter();
  const toolStart = adapter.parseOutputLine(
    JSON.stringify({
      type: 'item.started',
      item: { id: 'c1', type: 'command_execution', command: 'npm test' },
    }),
  );
  assert.equal(toolStart.length, 1);
  assert.equal(toolStart[0].type, 'tool_call');

  const msg = adapter.parseOutputLine(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'All tests passed' },
    }),
  );
  assert.equal(msg.length, 1);
  assert.equal(msg[0].type, 'chunk');
  if (msg[0].type === 'chunk') {
    assert.match(msg[0].text, /All tests passed/);
  }
});

test('DeepSeekAdapter parses delta, tool_call, and error events', () => {
  const adapter = new DeepSeekAdapter();
  const delta = adapter.parseOutputLine(JSON.stringify({ type: 'delta', text: 'hello' }));
  assert.equal(delta[0].type, 'chunk');

  const tool = adapter.parseOutputLine(
    JSON.stringify({ type: 'tool_call', id: 'tc1', name: 'read_file', args: { path: 'a.ts' } }),
  );
  assert.equal(tool[0].type, 'tool_call');

  const err = adapter.parseOutputLine(JSON.stringify({ type: 'error', message: 'boom' }));
  assert.equal(err[0].type, 'error');
});

test('GeminiAdapter parses stream-json message, tool_use, tool_result, and error', () => {
  const adapter = new GeminiAdapter();
  const msg = adapter.parseOutputLine(
    JSON.stringify({ type: 'message', role: 'assistant', content: 'Checking...', delta: true }),
  );
  assert.equal(msg[0].type, 'chunk');

  const toolUse = adapter.parseOutputLine(
    JSON.stringify({
      type: 'tool_use',
      tool_id: 'tu1',
      tool_name: 'run_shell',
      parameters: { cmd: 'ls' },
    }),
  );
  assert.equal(toolUse[0].type, 'tool_call');

  const toolRes = adapter.parseOutputLine(
    JSON.stringify({ type: 'tool_result', tool_id: 'tu1', tool_name: 'run_shell', status: 'ok', output: 'done' }),
  );
  assert.equal(toolRes[0].type, 'tool_result');
});

test('AdapterRegistry uses the configured CLI and always exposes the builtin simulator', async t => {
  const original = process.env.CODEX_BIN;
  process.env.CODEX_BIN = process.execPath;
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = original;
  });
  const registry = new AdapterRegistry();
  const detected = await registry.detectAll();
  const sim = detected.find((d) => d.kind === 'simulator');
  assert.ok(sim?.available);

  const codex = detected.find((d) => d.kind === 'codex');
  assert.ok(codex);
  assert.equal(codex.available, true);
  assert.equal(codex.binaryPath, process.execPath);
  assert.equal(codex.version, process.version);
});

test('HarnessRemoteAdapter discovers agents, runs a turn, and bridges permission approval', async () => {
  let permissionReplied = '';
  let sessionCreated = false;
  let promptSent = false;
  let pollCount = 0;

  const mockServer = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Basic ${Buffer.from('harness:secret').toString('base64')}`) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }

    const url = new URL(req.url || '/', 'http://localhost');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url.pathname === '/v1/machine') {
      json(200, {
        agents: [{ id: 'deepseek', label: 'DeepSeek Harness', backend: 'deepseek', state: 'ready' }],
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/agents/deepseek/session') {
      sessionCreated = true;
      json(200, { id: 'hr_ses_1' });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/agents/deepseek/session/hr_ses_1/prompt_async') {
      promptSent = true;
      json(204, {});
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/agents/deepseek/session/status') {
      pollCount++;
      json(200, { hr_ses_1: { type: pollCount < 2 ? 'busy' : 'idle' } });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/agents/deepseek/permission') {
      if (!permissionReplied) {
        json(200, [
          { id: 'unrelated', sessionID: 'hr_ses_2', permission: 'unrelated' },
          { id: 'ambiguous', permission: 'missing_session' },
          { id: 'perm_1', sessionID: 'hr_ses_1', permission: 'write_file', patterns: ['src/app.ts'] },
        ]);
      } else {
        json(200, []);
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/agents/deepseek/permission/perm_1/reply') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reply: string };
      permissionReplied = parsed.reply;
      json(200, { ok: true });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/agents/deepseek/session/hr_ses_1/message') {
      json(200, [
        {
          info: { id: 'msg2', sessionID: 'hr_ses_2', role: 'assistant', tokens: { input: 50, output: 1 } },
          parts: [{ type: 'text', text: 'Unrelated message' }],
        },
        {
          info: { id: 'msg1', role: 'assistant', tokens: { input: 120, output: 45 } },
          parts: [{ type: 'text', text: 'Bridged response from DeepSeek via harness-remote.' }],
        },
      ]);
      return;
    }

    json(404, { error: 'not found' });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address() as { port: number };

  try {
    const adapter = new HarnessRemoteAdapter({
      url: `http://127.0.0.1:${addr.port}`,
      username: 'harness',
      password: 'secret',
      pollIntervalMs: 30,
    });

    const detected = await adapter.detect();
    assert.equal(detected.available, true);
    assert.equal(adapter.listCachedAgents()[0].id, 'deepseek');

    const emitted: string[] = [];
    let externalId = '';
    let approvalCalled = false;

    const ac = new AbortController();
    const res = await adapter.runTurn({
      sessionId: 'local_1',
      hostId: 'pc1',
      cwd: process.cwd(),
      prompt: 'Check status',
      remoteAgentId: 'deepseek',
      signal: ac.signal,
      setExternalSessionId: (id) => {
        externalId = id;
      },
      emit: (ev) => {
        if (ev.type === 'chunk') emitted.push(ev.text);
      },
      requestApproval: async (request) => {
        assert.equal(request.description, 'write_file');
        approvalCalled = true;
        return { decision: 'approve' };
      },
    });

    assert.equal(sessionCreated, true);
    assert.equal(promptSent, true);
    assert.equal(externalId, 'hr_ses_1');
    assert.equal(approvalCalled, true);
    assert.equal(permissionReplied, 'once');
    assert.match(res.finalText, /Bridged response from DeepSeek/);
    assert.doesNotMatch(res.finalText, /Unrelated/);
    assert.equal(res.totalTokens, 165);
    assert.ok(emitted.join('').includes('Bridged response'));
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});
