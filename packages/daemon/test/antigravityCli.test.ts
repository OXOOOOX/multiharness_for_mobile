import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AntigravityCliAdapter,
  discoverAntigravityModels,
  parseAntigravityModelCatalog,
  parseAntigravityModels,
  resolveAntigravityModelArgs,
} from '../src/adapters/antigravityCli.js';
import { locateNativeSession, NativeAgent } from '../src/adapters/nativeAgent.js';
import { probeLocalCapabilities } from '../src/runtime/capabilities.js';
import { AntigravityAdapter } from '../src/runtime/antigravity/adapter.js';
import { SqliteStore } from '../src/store/sqliteStore.js';

function writeFakeAgy(dir: string, scriptBody: string): string {
  const file = path.join(dir, process.platform === 'win32' ? 'fake-agy.cmd' : 'fake-agy.mjs');
  if (process.platform === 'win32') {
    const jsFile = path.join(dir, 'fake-agy.mjs');
    fs.writeFileSync(jsFile, scriptBody, 'utf8');
    fs.writeFileSync(file, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}`, { mode: 0o755 });
  }
  return file;
}

test('AntigravityCliAdapter.parseOutputLine handles stream-json events', () => {
  const adapter = new AntigravityCliAdapter();

  assert.deepEqual(
    adapter.parseOutputLine(JSON.stringify({ event: 'init', conversation_id: 'conv-123' })),
    [],
  );

  assert.deepEqual(
    adapter.parseOutputLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello ' },
      }),
    ),
    [{ type: 'chunk', role: 'assistant', text: 'Hello ' }],
  );

  assert.deepEqual(
    adapter.parseOutputLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          step_index: 2,
          state: 'ACTIVE',
          tool_name: 'read_file',
          tool_info: { parameters: { path: 'README.md' } },
        },
      }),
    ),
    [
      {
        type: 'tool_call',
        callId: '2',
        toolName: 'read_file',
        argsPreview: JSON.stringify({ path: 'README.md' }),
      },
    ],
  );

  assert.deepEqual(
    adapter.parseOutputLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          step_index: 2,
          state: 'DONE',
          tool_name: 'read_file',
          tool_info: { output: 'file content' },
        },
      }),
    ),
    [
      {
        type: 'tool_result',
        callId: '2',
        toolName: 'read_file',
        ok: true,
        outputPreview: 'file content',
      },
    ],
  );

  assert.deepEqual(
    adapter.parseOutputLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          step_index: 3,
          state: 'DONE',
          tool_name: 'read_file',
          tool_info: { error: 'permission denied' },
        },
      }),
    ),
    [
      {
        type: 'tool_result',
        callId: '3',
        toolName: 'read_file',
        ok: false,
        outputPreview: 'permission denied',
      },
    ],
  );

  assert.deepEqual(
    adapter.parseOutputLine(
      JSON.stringify({
        event: 'result',
        result: { status: 'ERROR', error: 'quota exceeded' },
      }),
    ),
    [{ type: 'error', message: 'quota exceeded' }],
  );

  assert.deepEqual(adapter.parseOutputLine('plain stdout line'), [
    { type: 'chunk', role: 'assistant', text: 'plain stdout line\n' },
  ]);
});

test('parseAntigravityModels groups effort variants and preserves standalone models', () => {
  const sample = [
    '\x1b[2KFetching available models...',
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
    'gemini-4-neon-medium\tGemini Neon (Medium)',
    'gemini-4-neon-low\tGemini Neon (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'Error: ignore me',
  ].join('\n');
  const catalog = parseAntigravityModelCatalog(sample);
  assert.deepEqual(parseAntigravityModels(sample), [
    {
      id: 'gemini-4-neon',
      label: 'Gemini Neon',
      thinking: ['low', 'medium', 'high', 'xhigh'],
      defaultThinking: 'high',
      isDefault: false,
    },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', thinking: [], isDefault: false },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', thinking: [], isDefault: false },
    {
      id: 'claude-opus-5-5',
      label: 'Claude Opus 5.5',
      thinking: ['low', 'medium', 'high'],
      defaultThinking: 'medium',
      isDefault: false,
    },
  ]);

  assert.deepEqual(resolveAntigravityModelArgs('gemini-4-neon', 'xhigh', catalog), {
    model: 'gemini-4-neon-xhigh',
    effort: 'xhigh',
  });
  assert.deepEqual(resolveAntigravityModelArgs('gemini-4-neon', undefined, catalog), {
    model: 'gemini-4-neon-high',
    effort: 'high',
  });
  assert.deepEqual(resolveAntigravityModelArgs('gemini-pro-orchestrator-neon', undefined, catalog), {
    model: 'gemini-pro-orchestrator-neon',
    effort: undefined,
  });
  assert.deepEqual(resolveAntigravityModelArgs('gemini-4-neon-high', 'low', catalog), {
    model: 'gemini-4-neon-low',
    effort: 'low',
  });
  assert.deepEqual(
    resolveAntigravityModelArgs('gemini-4-neon', 'medium', {
      models: [],
      variants: new Map(),
      defaults: new Map(),
    }),
    { model: 'gemini-4-neon-medium', effort: 'medium' },
  );
});

test('AntigravityCliAdapter.detect respects auth state and AGY_BIN', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-agy-detect-'));
  const origBin = process.env.AGY_BIN;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  t.after(() => {
    if (origBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = origBin;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const fakeBin = writeFakeAgy(
    dir,
    `
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.6.1');
} else if (args[0] === 'models') {
  console.log('gemini-4-neon-high\\tGemini Neon (High)');
}
`,
  );
  process.env.AGY_BIN = fakeBin;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;

  const adapter = new AntigravityCliAdapter();
  const unauth = await adapter.detect();
  assert.equal(unauth.available, false);
  assert.equal(unauth.binaryPath, fakeBin);
  assert.equal(unauth.version, '1.6.1');

  const models = await discoverAntigravityModels(fakeBin);
  assert.equal(models.length, 1);
  assert.equal(models[0].id, 'gemini-4-neon');
  assert.equal(models[0].label, 'Gemini Neon');
  assert.deepEqual(models[0].thinking, ['high']);
  assert.equal(models[0].defaultThinking, 'high');

  const stateDir = path.join(dir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'jetski_state.pbtxt'), 'authenticated: true\n', 'utf8');

  const auth = await adapter.detect();
  assert.equal(auth.available, true);
  assert.equal(auth.version, '1.6.1');
});

test('AntigravityCliAdapter.runTurn sends prompt via stdin only and enforces readOnly flags', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-agy-run-'));
  const origBin = process.env.AGY_BIN;
  const origArgvLog = process.env.MH_TEST_AGY_CAPTURE;
  const captureFile = path.join(dir, 'capture.json');
  t.after(() => {
    if (origBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = origBin;
    if (origArgvLog === undefined) delete process.env.MH_TEST_AGY_CAPTURE;
    else process.env.MH_TEST_AGY_CAPTURE = origArgvLog;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const fakeBin = writeFakeAgy(
    dir,
    `
import fs from 'node:fs';
let stdin = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) stdin += chunk;
fs.writeFileSync(process.env.MH_TEST_AGY_CAPTURE, JSON.stringify({ argv: process.argv.slice(2), stdin }));
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-conv-42' }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'OK ' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'done' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-conv-42', status: 'SUCCESS', usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } }));
`,
  );

  process.env.AGY_BIN = fakeBin;
  process.env.MH_TEST_AGY_CAPTURE = captureFile;

  const adapter = new AntigravityCliAdapter();
  await assert.rejects(
    () =>
      adapter.runTurn({
        sessionId: 's1',
        hostId: 'h1',
        cwd: dir,
        prompt: 'should fail',
        readOnly: true,
        externalSessionId: 'conv-existing',
        signal: new AbortController().signal,
        emit() {},
        setExternalSessionId() {},
        requestApproval: async () => ({ decision: 'deny' }),
      }),
    /后台任务不能接续原生会话/,
  );

  let extId = '';
  const events: unknown[] = [];
  const secretPrompt = 'UNIQUE_STDIN_PROMPT_TOKEN_9876';
  const result = await adapter.runTurn({
    sessionId: 's2',
    hostId: 'h1',
    cwd: dir,
    prompt: secretPrompt,
    readOnly: true,
    model: 'gemini-4-neon',
    thinking: 'high',
    signal: new AbortController().signal,
    emit: (ev) => events.push(ev),
    setExternalSessionId: (id) => {
      extId = id;
    },
    requestApproval: async () => ({ decision: 'deny' }),
  });

  assert.equal(extId, 'agy-conv-42');
  assert.equal(result.finalText, 'OK done');
  assert.equal(result.promptTokens, 11);
  assert.equal(result.completionTokens, 7);
  assert.equal(result.totalTokens, 18);
  assert.equal(events.length, 2);

  const capture = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.ok(capture.argv.includes('--input-format'));
  assert.ok(capture.argv.includes('stream-json'));
  assert.ok(capture.argv.includes('--output-format'));
  assert.ok(!capture.argv.includes('--mode'));
  assert.ok(capture.argv.includes('--sandbox'));
  assert.ok(capture.argv.includes('--no-server'));
  assert.ok(capture.argv.includes('--disable-slash-commands'));
  assert.ok(capture.argv.includes('--model'));
  assert.ok(capture.argv.includes('gemini-4-neon-high'));
  assert.ok(capture.argv.includes('--effort'));
  assert.ok(capture.argv.includes('high'));
  assert.ok(!capture.argv.join(' ').includes(secretPrompt), 'Prompt must never appear in argv');

  const sent = JSON.parse(capture.stdin.trim());
  assert.deepEqual(sent, { event: 'user', message: { content: secretPrompt } });
});

test('NativeAgent runs agy acp and isolates -32002 desktop session errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-agy-acp-'));
  let agent: NativeAgent | undefined;
  t.after(async () => {
    if (agent) await agent.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const fakeBin = writeFakeAgy(
    dir,
    `
import readline from 'node:readline';
if (process.argv[2] !== 'acp') process.exit(2);
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
        agentInfo: { name: 'Fake AGY ACP', version: '1.6.1' },
      },
    });
  } else if (req.method === 'session/list') {
    send({ id: req.id, result: { sessions: [{ sessionId: 'cli-sess-1', cwd: req.params?.cwd || process.cwd(), title: 'CLI Chat' }] } });
  } else if (req.method === 'session/new') {
    send({ id: req.id, result: { sessionId: 'cli-sess-new' } });
  } else if (req.method === 'session/load') {
    if (req.params.sessionId === 'desktop-only-id') {
      send({ id: req.id, error: { code: -32002, message: 'session not found' } });
    } else {
      send({ id: req.id, result: {} });
    }
  } else if (req.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP reply' } },
      },
    });
    send({ id: req.id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 3 } } });
  } else if (req.method === 'session/close') {
    send({ id: req.id, result: {} });
  }
});
`,
  );

  const harness = {
    kind: 'antigravity' as const,
    displayName: 'Antigravity CLI',
    available: true,
    acp: true,
    binaryPath: fakeBin,
    version: '1.6.1',
    capabilities: {
      streamingJson: true,
      resumeSession: true,
      worktreeSupport: false,
      interactiveApproval: false,
    },
  };

  agent = new NativeAgent(harness, dir, () => {});
  await agent.initialize();

  const listed = await agent.list();
  assert.equal(listed.entries?.length, 1);
  assert.equal(listed.entries?.[0].externalSessionId, 'cli-sess-1');

  await assert.rejects(
    () => agent.acquire('desktop-only-id'),
    /agy acp 返回 -32002.*antigravity_cli 与 antigravity_desktop 严格隔离/,
  );

  await agent.acquire();
  assert.equal(agent.externalId, 'cli-sess-new');

  const turn = await agent.prompt({
    sessionId: 's-acp',
    hostId: 'h1',
    cwd: dir,
    prompt: 'hello acp',
    signal: new AbortController().signal,
    emit() {},
    setExternalSessionId() {},
    requestApproval: async () => ({ decision: 'deny' }),
  });
  assert.equal(turn.finalText, 'ACP reply');
  assert.equal(turn.promptTokens, 5);
  assert.equal(turn.completionTokens, 3);

  const located = locateNativeSession(harness, dir, 'cli-sess-1', 'antigravity_cli', 'mac-1');
  assert.equal(located.ok, true);
  assert.equal(located.copyText, 'agy --conversation cli-sess-1');
});

test('probeLocalCapabilities separates antigravity_cli harness states from antigravity_desktop', () => {
  const missing = probeLocalCapabilities({
    hostId: 'h1',
    antigravityConfigured: true,
    harnesses: [
      {
        kind: 'antigravity',
        displayName: 'Antigravity CLI',
        available: false,
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: false,
        },
      },
    ],
  });
  assert.equal(missing.find((p) => p.sourceKind === 'antigravity_desktop')?.availability, 'ready');
  assert.equal(missing.find((p) => p.sourceKind === 'antigravity_cli')?.availability, 'not_installed');

  const loggedOut = probeLocalCapabilities({
    hostId: 'h1',
    antigravityConfigured: false,
    harnesses: [
      {
        kind: 'antigravity',
        displayName: 'Antigravity CLI',
        available: false,
        binaryPath: '/usr/local/bin/agy',
        version: '1.6.1',
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: false,
        },
      },
    ],
  });
  assert.equal(loggedOut.find((p) => p.sourceKind === 'antigravity_desktop')?.availability, 'unauthorized');
  assert.equal(loggedOut.find((p) => p.sourceKind === 'antigravity_cli')?.availability, 'not_logged_in');

  const ready = probeLocalCapabilities({
    hostId: 'h1',
    antigravityConfigured: false,
    harnesses: [
      {
        kind: 'antigravity',
        displayName: 'Antigravity CLI',
        available: true,
        acp: true,
        binaryPath: '/usr/local/bin/agy',
        version: '1.6.1',
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: false,
        },
      },
    ],
  });
  assert.equal(ready.find((p) => p.sourceKind === 'antigravity_desktop')?.availability, 'unauthorized');
  const cli = ready.find((p) => p.sourceKind === 'antigravity_cli')!;
  assert.equal(cli.availability, 'ready');
  assert.equal(cli.harness, 'antigravity');
  assert.equal(cli.canDiscover, true);
  assert.equal(cli.canContinueSameThread, true);
  assert.equal(cli.canReleaseHandoff, true);
  assert.equal(cli.canLocateExact, true);
});

test('AntigravityAdapter reads real Desktop transcript.jsonl schema, hydrates across restart, and gates Assistant context', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-ag-desktop-'));
  const ws = path.join(dir, 'workspace');
  const brain = path.join(dir, 'brain');
  const convId = '11111111-2222-3333-4444-555555555555';
  const unauthId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const logDir = path.join(brain, convId, '.system_generated', 'logs');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const transcriptFile = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptFile,
    [
      JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: '2026-12-20T01:00:00Z', content: 'Summarize status' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-12-20T01:00:01Z', thinking: 'internal', tool_calls: [{ name: 'run' }] }),
      JSON.stringify({ type: 'GENERIC', step_index: 2, created_at: '2026-12-20T01:00:02Z', content: 'noisy raw tool output' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-12-20T01:00:03Z', content: 'All checks passed.' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const dbPath = path.join(dir, 'store.db');
  const store = new SqliteStore(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const adapter = new AntigravityAdapter(store, 'host-mac');
  const binding = adapter.registerBinding({
    hostId: 'host-mac',
    workspaceCwd: ws,
    allowedTranscriptRoot: brain,
    enabled: true,
  });

  adapter.authorizeThread(binding.bindingId, convId);

  // Post-restart hydration: fresh adapter instance over the same SqliteStore must still list authorized thread.
  const restarted = new AntigravityAdapter(store, 'host-mac');
  const hydrated = restarted.listThreads();
  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0].conversationId, convId);
  assert.equal(hydrated[0].surface, 'antigravity_desktop');
  assert.equal(hydrated[0].authorizedRead, true);

  // Deterministic transcript path lookup + real Desktop schema parsing (GENERIC skipped, empty PLANNER_RESPONSE skipped).
  const slice = restarted.readThread(binding.bindingId, convId);
  assert.equal(slice.messages.length, 2);
  assert.equal(slice.messages[0].role, 'user');
  assert.equal(slice.messages[0].text, 'Summarize status');
  assert.equal(slice.messages[0].messageId, 'step_0');
  assert.equal(slice.messages[0].createdAt, '2026-12-20T01:00:00Z');
  assert.equal(slice.messages[1].role, 'assistant');
  assert.equal(slice.messages[1].text, 'All checks passed.');
  assert.equal(slice.messages[1].messageId, 'step_3');

  // Assistant context: authorized ID returns messages; unauthorized ID returns authorized=false with no messages.
  const ctx = restarted.readAuthorizedContextForAssistant(`Check ${convId} and ${unauthId}`, []);
  assert.equal(ctx.authorizedDesktopThreads.length, 1);
  const authEntry = ctx.threads.find((th) => th.conversationId === convId)!;
  const unauthEntry = ctx.threads.find((th) => th.conversationId === unauthId)!;
  assert.equal(authEntry.authorized, true);
  assert.equal(authEntry.messages?.length, 2);
  assert.equal(unauthEntry.authorized, false);
  assert.equal(unauthEntry.messages, undefined);

  // Single authorized thread implicit fallback when user mentions Antigravity without UUID.
  const implicit = restarted.readAuthorizedContextForAssistant('Summarize my Antigravity desktop session', []);
  assert.equal(implicit.threads.length, 1);
  assert.equal(implicit.threads[0].conversationId, convId);
  assert.equal(implicit.threads[0].authorized, true);

  // disableBinding / enableBinding / removeBinding lifecycle.
  assert.equal(restarted.disableBinding(binding.bindingId).enabled, false);
  assert.equal(restarted.readAuthorizedContextForAssistant(`Check ${convId}`, []).threads[0].authorized, false);
  assert.equal(restarted.enableBinding(binding.bindingId).enabled, true);
  assert.equal(restarted.readAuthorizedContextForAssistant(`Check ${convId}`, []).threads[0].authorized, true);
  restarted.removeBinding(binding.bindingId);
  assert.equal(restarted.listBindings().length, 0);
});
